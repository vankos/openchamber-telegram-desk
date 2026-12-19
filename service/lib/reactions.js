'use strict';

// Telegram message reactions: a 👍/✅/❤️/👌 or 👎/❌ on a permission card or
// on an unambiguous yes/no question is the same answer as pressing its button.
// Everything else is one compact prompt to the selected session; nothing is guessed when
// the target is closed or more than one answer is possible.

const { visibleFields } = require('./forms');

const YES_EMOJI = new Set(['👍', '✅', '❤', '👌']);
const NO_EMOJI = new Set(['👎', '❌']);

const YES_LABELS = new Set([
  'да', 'yes', 'y', 'ок', 'ok', 'okay', 'разрешить', 'allow',
  'подтвердить', 'confirm', 'approve', 'accept', 'true', '1',
]);
const NO_LABELS = new Set([
  'нет', 'no', 'n', 'отмена', 'cancel', 'запретить', 'deny',
  'отклонить', 'reject', 'decline', 'false', '0',
]);

const REACTION_WINDOW_MS = 60_000;
const REACTION_LIMIT = 30;
const MESSAGE_TEXT_MAX = 160;

const normalizeEmoji = (value) => String(value ?? '')
  .replace(/[\uFE0E\uFE0F]/g, '')
  .replace(/[\u{1F3FB}-\u{1F3FF}]/gu, '')
  .trim();

const normalizeLabel = (value) => String(value ?? '')
  .toLowerCase()
  .replace(/[.,!?;:()[\]{}"'«»]/g, ' ')
  .replace(/\s+/g, ' ')
  .trim();

const decisionForEmoji = (emoji) => {
  const clean = normalizeEmoji(emoji);
  if (YES_EMOJI.has(clean)) return 'yes';
  if (NO_EMOJI.has(clean)) return 'no';
  return null;
};

const decisionForLabel = (label) => {
  const clean = normalizeLabel(label);
  if (YES_LABELS.has(clean)) return 'yes';
  if (NO_LABELS.has(clean)) return 'no';
  return null;
};

/**
 * Telegram sends the old and new reaction arrays on every change. Only the
 * additions are news: removing a reaction is not an answer, and re-sending the
 * same list is a duplicate. Custom emoji are kept as an opaque label so they
 * can still be forwarded, but they never auto-answer.
 */
const reactionLabels = (reaction) => {
  const labels = [];
  for (const item of Array.isArray(reaction) ? reaction : []) {
    if (!item || typeof item !== 'object') continue;
    const label = item.type === 'emoji' && typeof item.emoji === 'string'
      ? normalizeEmoji(item.emoji)
      : (item.type === 'custom_emoji' ? '[custom emoji]' : '');
    if (label && !labels.includes(label)) labels.push(label);
  }
  return labels;
};

const addedReactions = (oldReaction, newReaction) => {
  const oldLabels = new Set(reactionLabels(oldReaction));
  return reactionLabels(newReaction).filter((label) => !oldLabels.has(label));
};

/**
 * The one field a reaction can answer: a boolean, or a single-choice field
 * whose only two options are clearly yes and no. Anything else is ambiguous.
 */
const reactionChoice = (form) => {
  if (!form || form.closed) return null;
  const fields = visibleFields(form);
  if (fields.length !== 1) return null;
  const field = fields[0];
  if (field.type === 'external') return null;
  if (field.type === 'boolean') {
    return {
      field,
      yes: { value: 'true', label: 'Yes' },
      no: { value: 'false', label: 'No' },
    };
  }
  if (field.type === 'multiselect' || field.options.length !== 2) return null;
  const decided = field.options.map((option) => ({
    option,
    decision: decisionForLabel(option.label),
  }));
  const yes = decided.find((entry) => entry.decision === 'yes');
  const no = decided.find((entry) => entry.decision === 'no');
  if (!yes || !no) return null;
  return { field, yes: yes.option, no: no.option };
};

const clipText = (value, max = MESSAGE_TEXT_MAX) => {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
};

const createReactionHandler = ({
  store,
  host,
  answerEngine,
  commands,
  logger = null,
  clock = Date.now,
}) => {
  const windows = new Map();

  const withinRate = (chatId) => {
    const now = clock();
    const key = String(chatId);
    const attempts = (windows.get(key) ?? []).filter((at) => at > now - REACTION_WINDOW_MS);
    if (attempts.length >= REACTION_LIMIT) {
      windows.set(key, attempts);
      return false;
    }
    attempts.push(now);
    windows.set(key, attempts);
    return true;
  };

  const findTarget = (chatId, messageId) => {
    const state = store.state;
    for (const permission of Object.values(state.permissions ?? {})) {
      if (permission && permission.chatId === chatId && permission.messageId === messageId) {
        return { kind: 'permission', permission };
      }
    }
    for (const form of Object.values(state.forms ?? {})) {
      if (form && form.chatId === chatId && form.messageId === messageId) {
        return { kind: 'form', form };
      }
    }
    const now = clock();
    for (const prompt of Object.values(state.menuPrompts ?? {})) {
      if (prompt && prompt.chatId === chatId && prompt.messageId === messageId
        && (!Number.isFinite(prompt.expiresAt) || prompt.expiresAt > now)) {
        return { kind: 'menu', prompt };
      }
    }
    for (const entry of Object.values(state.menuRefs ?? {})) {
      if (entry && entry.chatId === chatId && entry.messageId === messageId
        && (!Number.isFinite(entry.expiresAt) || entry.expiresAt > now)) {
        return { kind: 'menu', entry };
      }
    }
    const route = store.messageRoute(chatId, messageId);
    if (route) return { kind: 'message', route };
    return null;
  };

  const targetPhrase = (target, messageId) => {
    if (!target) return `на сообщение #${messageId}`;
    if (target.kind === 'permission') {
      const action = target.permission?.action && target.permission.action !== 'unknown'
        ? ` «${clipText(target.permission.action, 80)}»`
        : '';
      return `на запрос разрешения${action}`;
    }
    if (target.kind === 'form') return `на вопрос «${clipText(target.form?.title)}»`;
    if (target.kind === 'menu') {
      const label = target.prompt?.name || target.entry?.label || target.entry?.screen || '';
      return label ? `на меню «${clipText(label, 80)}»` : 'на меню';
    }
    if (target.kind === 'message') {
      const title = target.route?.sessionTitle;
      return title ? `на сообщение «${clipText(title)}»` : `на сообщение #${messageId}`;
    }
    return `на сообщение #${messageId}`;
  };

  // A card can only be answered while it is still open and belongs to the
  // current selection. Otherwise the reaction is information for the selected
  // session, not a click: the card may have been closed or replaced already.
  const canAnswer = (sessionId) => {
    const current = store.selection();
    if (!current?.sessionId) return false;
    return sessionId === current.sessionId;
  };

  const autoAnswer = async (target, decision) => {
    if (!target) return null;
    if (target.kind === 'permission') {
      const permission = target.permission;
      if (!permission || permission.closed) return null;
      if (!canAnswer(permission.sessionId)) return null;
      return answerEngine.answerPermission(permission, decision === 'yes' ? 'allow' : 'deny');
    }
    if (target.kind === 'form') {
      const form = target.form;
      if (!form || form.closed) return null;
      if (!canAnswer(form.sessionId)) return null;
      const choice = reactionChoice(form);
      if (!choice) return null;
      const option = decision === 'yes' ? choice.yes : choice.no;
      return answerEngine.chooseOption({
        kind: 'question',
        sessionId: form.sessionId,
        formId: form.formId,
        fieldKey: choice.field.key,
        value: option.value,
        label: option.label,
      });
    }
    return null;
  };

  const forwardToSelection = async (target, labels, messageId) => {
    const current = store.selection();
    if (!current?.sessionId) {
      logger?.debug?.('Telegram reaction not forwarded: no selection', { messageId });
      return false;
    }
    const text = `Пользователь отреагировал ${labels.join(' ')} ${targetPhrase(target, messageId)}.`;
    try {
      await host.sessions.send(current.sessionId, text);
      store.watchSession(current.sessionId);
      logger?.info?.('Telegram reaction forwarded to the selected session', { messageId, reactions: labels.length });
      return true;
    } catch (error) {
      logger?.warn?.('Could not forward a Telegram reaction', { code: error?.code, status: error?.status });
      return false;
    }
  };

  const handleReactionUpdate = async (update) => {
    if (!update || typeof update !== 'object') return;
    const chatId = update.chat?.id;
    const messageId = update.message_id;
    const user = update.user;
    const userId = user?.id;
    if (!Number.isSafeInteger(chatId) || !Number.isSafeInteger(messageId)) return;
    if (!user || user.is_bot) return;
    if (!Number.isSafeInteger(userId)) return;
    // Reactions are user input from the chat that selected the current session
    // (or the primary chat before a choice). The allowlist still has to accept
    // the user, like any other update.
    const activeChatId = store.selection()?.chatId ?? store.state.primaryChatId;
    if (activeChatId !== chatId) return;
    if (!commands.isAllowed({ userId, chatId })) return;
    if (typeof commands.currentAllowlist === 'function') {
      const effective = commands.currentAllowlist().effective ?? [];
      if (!effective.includes(userId)) return;
    }

    const added = addedReactions(update.old_reaction, update.new_reaction);
    if (!added.length) return;
    const fresh = added.filter((label) => !store.reactionHandled(`${chatId}:${messageId}:${userId}:${label}`));
    if (!fresh.length) return;
    if (!withinRate(chatId)) {
      logger?.debug?.('Telegram reaction dropped by rate limit', { chatId });
      return;
    }

    const target = findTarget(chatId, messageId);
    let answered = false;
    if (fresh.length === 1) {
      const decision = decisionForEmoji(fresh[0]);
      if (decision) {
        let outcome = null;
        try {
          outcome = await autoAnswer(target, decision);
        } catch (error) {
          logger?.warn?.('Could not answer a Telegram reaction automatically', {
            kind: target?.kind,
            code: error?.code,
            status: error?.status,
          });
        }
        answered = Boolean(outcome?.ok);
      }
    }

    if (!answered) await forwardToSelection(target, fresh, messageId);

    for (const label of fresh) store.markReaction(`${chatId}:${messageId}:${userId}:${label}`);
    await store.flush();
  };

  return {
    handleReactionUpdate,
  };
};

module.exports = {
  createReactionHandler,
  addedReactions,
  reactionLabels,
  reactionChoice,
  decisionForEmoji,
  decisionForLabel,
  normalizeEmoji,
  normalizeLabel,
};
