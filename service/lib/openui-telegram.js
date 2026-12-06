'use strict';

const { createOpenUiOutbound } = require('./openui-outbound');

const CAPTION_LIMIT = 1024;
const TEXT_LIMIT = 4096;
const MAX_MEDIA = 10;
const EMPTY_KEYBOARD_TEXT = 'Choose an option below.';

const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[char]));

const chunks = (items, size) => {
  const out = [];
  for (let index = 0; index < items.length; index += size) out.push(items.slice(index, index + size));
  return out;
};

const splitText = (value, limit = TEXT_LIMIT) => {
  const source = String(value ?? '');
  const out = [];
  let rest = source;
  while (rest.length > limit) {
    let cut = rest.lastIndexOf('\n', limit);
    if (cut < Math.floor(limit / 2)) cut = limit;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\r?\n/, '');
  }
  if (rest) out.push(rest);
  return out;
};

const createOpenUiTelegram = ({
  telegram,
  outbound = createOpenUiOutbound(),
  logger = null,
} = {}) => {
  if (!telegram) throw new Error('createOpenUiTelegram needs a Telegram client');
  // Keep the underlying client as the live source of truth: a method replaced on
  // it (tests, token changes) must be seen by every wrapped call.
  const api = telegram;

  const sendImages = async ({
    chatId,
    images,
    caption = null,
    captionPlain = null,
    replyToMessageId = null,
    disableNotification = false,
  }) => {
    if (!images.length) return null;
    const groups = chunks(images, MAX_MEDIA);
    let first = null;
    let last = null;
    for (let index = 0; index < groups.length; index += 1) {
      const group = groups[index];
      const imageCaption = index === 0 ? caption : null;
      const imageCaptionPlain = index === 0 ? captionPlain : null;
      const result = group.length === 1
        ? await api.sendPhoto({
          chatId,
          photo: group[0],
          caption: imageCaption,
          captionPlain: imageCaptionPlain,
          replyToMessageId: index === 0 ? replyToMessageId : null,
          disableNotification,
        })
        : await api.sendMediaGroup({
          chatId,
          photos: group,
          caption: imageCaption,
          captionPlain: imageCaptionPlain,
          replyToMessageId: index === 0 ? replyToMessageId : null,
          disableNotification,
        });
      const list = Array.isArray(result) ? result : [result];
      if (!first) first = list[0] || null;
      last = list[list.length - 1] || last;
    }
    return { first, last };
  };

  const prepareText = async (text, plain) => {
    const source = typeof plain === 'string' ? plain : String(text ?? '');
    const prepared = await outbound.prepare(source);
    const htmlSource = typeof text === 'string' && text ? text : escapeHtml(source);
    return {
      ...prepared,
      html: outbound.strip(htmlSource),
      plain: prepared.text,
    };
  };

  // Telegram accepts 4096 characters in a message. A block can push an HTML
  // part over that limit; keep formatting when it fits and split the plain text
  // when it does not, so a screenshot never turns a short reply into a failed
  // delivery.
  const sendCleanText = async ({
    chatId,
    html,
    plain,
    keyboard = null,
    replyToMessageId = null,
    disableNotification = false,
    timeoutMs = undefined,
  }) => {
    const source = String(plain ?? '');
    if (!source) return null;
    if (source.length <= TEXT_LIMIT && String(html ?? '').length <= TEXT_LIMIT) {
      return api.sendMessage({
        chatId,
        text: html || escapeHtml(source),
        plain: source,
        keyboard,
        replyToMessageId,
        disableNotification,
        timeoutMs,
      });
    }
    const parts = splitText(source);
    let last = null;
    for (let index = 0; index < parts.length; index += 1) {
      const part = parts[index];
      last = await api.sendMessage({
        chatId,
        text: escapeHtml(part),
        plain: part,
        keyboard: index === parts.length - 1 ? keyboard : null,
        replyToMessageId: index === 0 ? replyToMessageId : null,
        disableNotification,
        timeoutMs,
      });
    }
    return last;
  };

  const captionFits = (prepared) => (
    prepared.plain.length <= CAPTION_LIMIT
    && String(prepared.html ?? '').length <= CAPTION_LIMIT
  );

  const sendKeyboardFallback = async ({
    chatId,
    keyboard,
    replyToMessageId = null,
    disableNotification = false,
    timeoutMs = undefined,
  }) => api.sendMessage({
    chatId,
    text: escapeHtml(EMPTY_KEYBOARD_TEXT),
    plain: EMPTY_KEYBOARD_TEXT,
    keyboard,
    replyToMessageId,
    disableNotification,
    timeoutMs,
  });

  const sendOpenUiText = async ({
    chatId,
    text,
    plain = null,
    keyboard = null,
    replyToMessageId = null,
    disableNotification = false,
    timeoutMs = undefined,
  }) => {
    const prepared = await prepareText(text, plain);
    if (!prepared.images.length) {
      const sent = await sendCleanText({
        chatId,
        html: prepared.html,
        plain: prepared.plain,
        keyboard,
        replyToMessageId,
        disableNotification,
        timeoutMs,
      });
      if (sent) return sent;
      return keyboard
        ? sendKeyboardFallback({ chatId, keyboard, replyToMessageId, disableNotification, timeoutMs })
        : null;
    }
    if (!keyboard && captionFits(prepared)) {
      const sent = await sendImages({
        chatId,
        images: prepared.images,
        caption: prepared.html || null,
        captionPlain: prepared.plain || null,
        replyToMessageId,
        disableNotification,
      });
      return sent?.first || null;
    }
    await sendImages({ chatId, images: prepared.images, disableNotification });
    const sent = await sendCleanText({
      chatId,
      html: prepared.html,
      plain: prepared.plain,
      keyboard,
      replyToMessageId,
      disableNotification,
      timeoutMs,
    });
    if (sent) return sent;
    return keyboard
      ? sendKeyboardFallback({ chatId, keyboard, replyToMessageId, disableNotification, timeoutMs })
      : null;
  };

  const stripCaption = async (caption, captionPlain) => {
    if (!outbound.hasBlocks(captionPlain || caption || '')) return null;
    return prepareText(caption, captionPlain);
  };

  const sendPhoto = async ({
    chatId,
    photo,
    caption = null,
    captionPlain = null,
    replyToMessageId = null,
    disableNotification = false,
  }) => {
    const prepared = await stripCaption(caption, captionPlain);
    if (!prepared?.images?.length) {
      if (!prepared) {
        return api.sendPhoto({ chatId, photo, caption, captionPlain, replyToMessageId, disableNotification });
      }
      return api.sendPhoto({
        chatId,
        photo,
        caption: prepared.html || null,
        captionPlain: prepared.plain || null,
        replyToMessageId,
        disableNotification,
      });
    }
    const sent = await sendImages({
      chatId,
      images: [photo, ...prepared.images],
      caption: prepared.html || null,
      captionPlain: prepared.plain || null,
      replyToMessageId,
      disableNotification,
    });
    return sent?.first || null;
  };

  const sendMediaGroup = async ({
    chatId,
    photos = [],
    caption = null,
    captionPlain = null,
    replyToMessageId = null,
    disableNotification = false,
  }) => {
    const prepared = await stripCaption(caption, captionPlain);
    if (!prepared?.images?.length) {
      return api.sendMediaGroup({
        chatId,
        photos,
        caption: prepared ? (prepared.html || null) : caption,
        captionPlain: prepared ? (prepared.plain || null) : captionPlain,
        replyToMessageId,
        disableNotification,
      });
    }
    const images = [...photos, ...prepared.images];
    const groups = chunks(images, MAX_MEDIA);
    const messages = [];
    for (let index = 0; index < groups.length; index += 1) {
      const group = groups[index];
      const result = group.length === 1
        ? await api.sendPhoto({
          chatId,
          photo: group[0],
          caption: index === 0 ? (prepared.html || null) : null,
          captionPlain: index === 0 ? (prepared.plain || null) : null,
          replyToMessageId: index === 0 ? replyToMessageId : null,
          disableNotification,
        })
        : await api.sendMediaGroup({
          chatId,
          photos: group,
          caption: index === 0 ? (prepared.html || null) : null,
          captionPlain: index === 0 ? (prepared.plain || null) : null,
          replyToMessageId: index === 0 ? replyToMessageId : null,
          disableNotification,
        });
      messages.push(...(Array.isArray(result) ? result : [result]));
    }
    return messages;
  };

  const sendDocument = async ({
    chatId,
    document,
    caption = null,
    captionPlain = null,
    replyToMessageId = null,
    disableNotification = false,
  }) => {
    const prepared = await stripCaption(caption, captionPlain);
    if (!prepared?.images?.length) {
      return api.sendDocument({
        chatId,
        document,
        caption: prepared ? (prepared.html || null) : caption,
        captionPlain: prepared ? (prepared.plain || null) : captionPlain,
        replyToMessageId,
        disableNotification,
      });
    }
    await sendImages({
      chatId,
      images: prepared.images,
      caption: prepared.html || null,
      captionPlain: prepared.plain || null,
      disableNotification,
    });
    return api.sendDocument({
      chatId,
      document,
      caption: null,
      captionPlain: null,
      replyToMessageId: null,
      disableNotification,
    });
  };

  const sendRichMessage = async ({
    chatId,
    rich,
    keyboard = null,
    replyToMessageId = null,
    disableNotification = false,
  }) => {
    const markdown = typeof rich?.markdown === 'string' ? rich.markdown : null;
    if (!markdown || !outbound.hasBlocks(markdown)) {
      return api.sendRichMessage({ chatId, rich, keyboard, replyToMessageId, disableNotification });
    }
    const prepared = await outbound.prepare(markdown);
    if (prepared.images.length) {
      await sendImages({ chatId, images: prepared.images, disableNotification });
    }
    return sendCleanText({
      chatId,
      html: escapeHtml(prepared.text),
      plain: prepared.text,
      keyboard,
      replyToMessageId,
      disableNotification,
    });
  };

  const editMessageText = async ({
    chatId,
    messageId,
    text,
    plain = null,
    keyboard = null,
    timeoutMs = undefined,
  }) => {
    if (!outbound.hasBlocks(plain || text || '')) {
      return api.editMessageText({ chatId, messageId, text, plain, keyboard, timeoutMs });
    }
    // An edit cannot attach media. Send the screenshot(s) and the text as a new
    // message instead of editing the old one, so the block never becomes text.
    return sendOpenUiText({
      chatId,
      text,
      plain: typeof plain === 'string' ? plain : null,
      keyboard,
      timeoutMs,
    });
  };

  const sendMessage = async (input) => {
    const source = typeof input?.plain === 'string' ? input.plain : String(input?.text ?? '');
    if (!outbound.hasBlocks(source)) return api.sendMessage(input);
    return sendOpenUiText(input);
  };

  const wrapper = Object.create(telegram);
  Object.assign(wrapper, {
    sendMessage,
    sendPhoto,
    sendMediaGroup,
    sendDocument,
    sendRichMessage,
    editMessageText,
    openuiHasBlocks: (text) => outbound.hasBlocks(text),
    openui: outbound,
  });
  Object.defineProperty(wrapper, 'token', {
    get: () => telegram.token,
    enumerable: true,
    configurable: true,
  });
  void logger;
  return wrapper;
};

module.exports = {
  CAPTION_LIMIT,
  MAX_MEDIA,
  createOpenUiTelegram,
};
