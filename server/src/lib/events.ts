import { EventEmitter } from 'node:events'

/**
 * 서버 안 이벤트 (워크플로 등 부가 기능이 chat 서비스를 직접 import 하지 않고 듣도록).
 *  message.posted  { messageId, channelId, userId, parentId, kind, text }
 *  reaction.added  { messageId, channelId, userId, emoji }
 *  member.joined   { channelId, userId }
 */
export const bus = new EventEmitter()
bus.setMaxListeners(50)
