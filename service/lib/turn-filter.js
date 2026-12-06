'use strict';

const CREW_CHAT = /^#\s*crew chat\b/i;
const NO_REPLY = /^\s*NO[\s_-]?REPLY\b/i;

const messageText = (message) => {
  if (typeof message?.text === 'string' && message.text.trim()) return message.text;
  const parts = Array.isArray(message?.content) ? message.content : [];
  return parts
    .filter((part) => part?.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('\n');
};

const isCrewChat = (text) => CREW_CHAT.test(String(text ?? '').trim());

const isAgentPrompt = (message) => Boolean(
  message?.metadata?.openchamber?.promptedBy
  || message?.metadata?.schedule?.id,
);
const isNoReply = (text) => NO_REPLY.test(String(text ?? '').trim());

const isRealUserMessage = (message) => {
  if (!message || message.type !== 'user') return false;
  const text = messageText(message);
  if (!text.trim()) return false;
  if (isCrewChat(text)) return false;
  if (isAgentPrompt(message)) return false;
  return true;
};

const replyMatches = (assistantText, replyText) => {
  const assistant = String(assistantText ?? '').trim();
  const reply = String(replyText ?? '').trim();
  if (!assistant || !reply) return false;
  if (assistant === reply) return true;
  const assistantHead = assistant.slice(0, 200);
  const replyHead = reply.slice(0, 200);
  return assistant.startsWith(replyHead) || reply.startsWith(assistantHead);
};

/**
 * Messages are newest first. Find the user message that started the turn that
 * produced `reply`: the first user message older than the matching assistant
 * reply. If the reply cannot be matched, fall back to the latest user message.
 */
const findTurnStart = (messages, reply = null) => {
  const list = Array.isArray(messages) ? messages : [];
  const replyText = String(reply ?? '').trim();
  const assistantIndex = replyText
    ? list.findIndex((message) => message?.type === 'assistant' && replyMatches(messageText(message), replyText))
    : -1;
  const from = assistantIndex >= 0 ? assistantIndex + 1 : 0;
  for (let index = from; index < list.length; index += 1) {
    if (list[index]?.type === 'user') return list[index];
  }
  return list.find((message) => message?.type === 'user') ?? null;
};

/**
 * A turn may reach Telegram only when a real user message started it. `null`
 * means no classifier is configured (tests/legacy callers) and keeps the old
 * behaviour; a configured classifier with no readable messages fails closed.
 */
const classifyTurn = ({ messages = null, reply = null } = {}) => {
  if (messages === null || messages === undefined) return { forward: true, reason: 'no classifier' };
  const user = findTurnStart(messages, reply);
  if (!user) return { forward: false, reason: 'no user message' };
  if (isCrewChat(messageText(user))) return { forward: false, reason: 'crew chat' };
  if (isAgentPrompt(user)) return { forward: false, reason: 'worker/system prompt' };
  if (!isRealUserMessage(user)) return { forward: false, reason: 'not a real user message' };
  return { forward: true, reason: 'user message' };
};

module.exports = {
  classifyTurn,
  findTurnStart,
  isAgentPrompt,
  isCrewChat,
  isNoReply,
  isRealUserMessage,
  messageText,
  replyMatches,
};
