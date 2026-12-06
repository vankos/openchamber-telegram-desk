'use strict';

const { safeError } = require('./log');
const { hasOpenUiBlocks } = require('./openui-lang');

const createOutbox = ({
  store,
  telegram,
  logger,
  clock = Date.now,
  onDelivered = null,
  onFailed = null,
  isChatAllowed = () => true,
} = {}) => {
  let activeDrain = null;

  const finish = (item, delivery, detail = null) => {
    if (item.eventId) store.updateRecent(item.eventId, { delivery, ...(detail ? { detail } : {}) });
    if (delivery === 'failed') store.bump('errors');
    if (delivery === 'failed') onFailed?.(item, detail);
  };

  const deliver = async (item) => {
    const recordRoute = (message) => {
      const messageId = message?.message_id;
      if (item.sessionId && Number.isSafeInteger(messageId)) {
        store.recordMessage(item.chatId, messageId, {
          sessionId: item.sessionId,
          sessionTitle: item.sessionTitle,
          kind: item.kind,
          formKey: item.formKey,
        });
      }
      return Number.isSafeInteger(messageId) ? messageId : null;
    };
    const complete = (message, messageId) => {
      if (item.formKey) {
        const form = store.state.forms[item.formKey];
        if (form) {
          form.messageId = Number.isSafeInteger(messageId) ? messageId : form.messageId;
          form.chatId = item.chatId;
          form.updatedAt = clock();
        }
      }
      if (item.permissionRef) {
        const permission = Object.values(store.state.permissions).find((entry) => entry.ref === item.permissionRef);
        if (permission) {
          permission.messageId = Number.isSafeInteger(messageId) ? messageId : permission.messageId;
          permission.chatId = item.chatId;
        }
      }
      store.removeOutbox(item.id);
      store.bump('sent');
      finish(item, 'sent');
      onDelivered?.(item, message);
    };

    // A lead reply may carry photos. Send them first so the captioned album
    // appears above any separate text; every Telegram message id is mapped back
    // to the session, so replying to any photo still routes to the lead.
    const deliverMedia = async () => {
      const photos = Array.isArray(item.photos) ? item.photos : [];
      if (!photos.length) return { last: null };
      let last = null;
      let lastId = null;
      for (let start = 0; start < photos.length; start += 10) {
        const group = photos.slice(start, start + 10);
        const caption = start === 0 ? item.caption : null;
        const captionPlain = start === 0 ? item.captionPlain : null;
        const replyToMessageId = start === 0 ? item.replyToMessageId : null;
        const disableNotification = item.kind === 'finish';
        if (group.length === 1) {
          const message = await telegram.sendPhoto({
            chatId: item.chatId,
            photo: group[0],
            caption,
            captionPlain,
            replyToMessageId,
            disableNotification,
          });
          last = message;
          lastId = recordRoute(message) ?? lastId;
          continue;
        }
        const messages = await telegram.sendMediaGroup({
          chatId: item.chatId,
          photos: group,
          caption,
          captionPlain,
          replyToMessageId,
          disableNotification,
        });
        for (const message of Array.isArray(messages) ? messages : []) {
          last = message;
          lastId = recordRoute(message) ?? lastId;
        }
      }
      return { last, lastId };
    };

    const hasText = (Array.isArray(item.parts) && item.parts.some((part) => String(part?.text ?? '').trim() || String(part?.plain ?? '').trim()))
      || Boolean(String(item.text ?? '').trim() || String(item.plain ?? '').trim());
    const media = item.sentMedia
      ? { last: null, lastId: null, skipped: true }
      : await deliverMedia();
    if (item.caption && !media.skipped && media.last) {
      // The reply fits the Telegram caption limit: the photos carry the text.
      complete(media.last, media.lastId);
      return;
    }
    if (!item.caption && media.last && !hasText) {
      // Image-only reply: the photos are the whole message, with no heading or
      // empty text call after them.
      complete(media.last, media.lastId);
      return;
    }
    if (!item.caption && media.last) {
      // The photos are above; mark them before the text so a transient text
      // failure does not upload the same album again. The text no longer needs
      // to reply to the user's message: the first photo already does.
      store.updateOutbox(item.id, { sentMedia: true, replyToMessageId: null });
      item.sentMedia = true;
      item.replyToMessageId = null;
    }

    // A rich message is sent as Telegram markdown and cannot carry images. If
    // the reply contains an openui-lang block, use the HTML parts path instead:
    // the Telegram wrapper strips the program and sends its screenshot(s).
    if (item.rich && hasOpenUiBlocks(item.rich.markdown)) {
      store.updateOutbox(item.id, { rich: null });
      item.rich = null;
    }
    if (item.rich && !(item.sentParts > 0) && typeof telegram.sendRichMessage === 'function') {
      try {
        const message = await telegram.sendRichMessage({
          chatId: item.chatId,
          rich: item.rich,
          keyboard: item.keyboard,
          replyToMessageId: item.replyToMessageId,
          disableNotification: item.kind === 'finish',
        });
        complete(message, recordRoute(message));
        return;
      } catch (error) {
        if (error?.transient || error?.code === 401 || error?.code === 'NO_TOKEN') throw error;
        logger?.warn('Rich message was refused; falling back to HTML parts', {
          eventId: item.eventId,
          code: error?.code,
          description: error?.description,
        });
        store.updateOutbox(item.id, { rich: null });
        item.rich = null;
      }
    }

    const parts = Array.isArray(item.parts) && item.parts.length
      ? item.parts
      : [{ text: item.text, plain: item.plain }];
    const start = Number.isSafeInteger(item.sentParts) && item.sentParts > 0 ? item.sentParts : 0;
    let lastMessage = null;
    let lastMessageId = null;
    for (let index = start; index < parts.length; index += 1) {
      const part = parts[index];
      const isLast = index === parts.length - 1;
      const message = await telegram.sendMessage({
        chatId: item.chatId,
        text: part.text,
        plain: part.plain,
        keyboard: isLast ? item.keyboard : null,
        replyToMessageId: index === 0 ? item.replyToMessageId : null,
        disableNotification: item.kind === 'finish',
      });
      lastMessage = message;
      lastMessageId = recordRoute(message) ?? lastMessageId;
      if (!isLast) store.updateOutbox(item.id, { sentParts: index + 1 });
    }
    complete(lastMessage, lastMessageId);
  };

  const drain = () => {
    if (activeDrain) return activeDrain;
    const current = (async () => {
      const priority = { form: 0, permission: 0, page: 0, event: 1, failure: 1, finish: 2, test: 3 };
      const due = store.dueOutbox(clock()).sort((left, right) => (
        (priority[left.kind] ?? 1) - (priority[right.kind] ?? 1)
        || (left.createdAt ?? 0) - (right.createdAt ?? 0)
      ));
      try {
        for (const item of due) {
          if (!isChatAllowed(item.chatId)) {
            store.removeOutbox(item.id);
            finish(item, 'failed', 'chat was removed from the allowlist');
            logger?.warn('Dropped an outbox item for a chat that is no longer allowed', { eventId: item.eventId });
            continue;
          }
          try {
            await deliver(item);
          } catch (error) {
            if (error?.code === 'NO_TOKEN') {
              store.updateOutbox(item.id, { nextAt: clock() + 30_000, lastError: 'no bot token configured' });
              continue;
            }
            if (error?.code === 401) {
              store.updateOutbox(item.id, { nextAt: clock() + 60_000, lastError: 'bot token was rejected' });
              continue;
            }
            const attempts = (item.attempts ?? 0) + 1;
            const transient = error?.transient === true;
            if (!transient || attempts >= 8) {
              store.removeOutbox(item.id);
              const detail = safeError(error);
              finish(item, 'failed', detail.description ?? detail.message ?? 'send failed');
              logger?.warn('Dropped an outbox item', {
                kind: item.kind,
                eventId: item.eventId,
                attempts,
                code: error?.code,
                description: error?.description,
              });
              continue;
            }
            const waitSeconds = error?.retryAfter || Math.min(60, 2 ** attempts);
            store.updateOutbox(item.id, {
              attempts,
              nextAt: clock() + waitSeconds * 1000,
              lastError: error?.description ?? 'transient send failure',
            });
            logger?.debug('Outbox send will retry', { kind: item.kind, attempts, waitSeconds });
          }
        }
      } finally {
        await store.flush();
      }
    })();
    activeDrain = current;
    void current.finally(() => {
      if (activeDrain === current) activeDrain = null;
    }).catch(() => {});
    return current;
  };

  return {
    enqueue(item) {
      const entry = store.addOutbox(item);
      void drain();
      return entry;
    },
    drain,
    get size() {
      return store.state.outbox.length;
    },
  };
};

module.exports = {
  createOutbox,
};
