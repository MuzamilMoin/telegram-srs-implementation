import express, { type NextFunction, type Request, type Response } from 'express';
import { DomainError, fail } from '../domain/errors.js';
import type { App } from '../app.js';
import { DevSms } from '../infra/gateways.js';
import { demoPage } from './demoPage.js';

type Handler = (uid: number, b: any, req: Request) => Promise<unknown>;

const date = (v: unknown): Date | undefined => (v === undefined || v === null || v === '' ? undefined : new Date(v as string));
const num = (v: unknown): number => Number(v);

/** Client API under /v1 (Bearer session token) and Bot API under /bot<token>/<method>. */
export function createHttpApp(app: App) {
  const http = express();
  http.use(express.json({ limit: '25mb' }));
  http.use(express.raw({ type: 'application/octet-stream', limit: '512kb' }));

  http.get('/health', (_req, res) => res.json({ ok: true }));
  http.get('/', (_req, res) => res.type('html').send(demoPage));

  // ---- Module 1: auth (no token) ----
  const open = (path: string, fn: (b: any, req: Request) => Promise<unknown>) =>
    http.post(path, (req, res, next) => fn(req.body ?? {}, req).then((r) => res.json(r ?? { ok: true }), next));
  // Dev mode only (no real SMS gateway): the code is also returned so the test page can sign in.
  open('/v1/auth/sendCode', async (b) => {
    const r = await app.auth.sendCode(b.phone);
    const sms = app.ctx.gw.sms;
    return sms instanceof DevSms ? { ...r, devCode: sms.sent.get(b.phone) } : r;
  });
  open('/v1/auth/signIn', (b) => app.auth.signIn(b.phone, b.codeHash, b.code, b.device));
  open('/v1/auth/signUp', (b) => app.auth.signUp(b.phone, b.codeHash, b.firstName, b.lastName, b.device));
  open('/v1/auth/checkPassword', (b) => app.auth.checkPassword(b.loginToken, b.password, b.device));
  open('/v1/auth/recovery/request', (b) => app.auth.requestPasswordRecovery(b.loginToken));
  open('/v1/auth/recovery/confirm', (b) => app.auth.recoverPassword(b.loginToken, b.code, b.device));
  open('/v1/auth/passkey/challenge', () => app.auth.passkeyChallenge());
  open('/v1/auth/passkey/login', (b) => app.auth.loginWithPasskey({ id: b.id, challenge: b.challenge, signCount: Number(b.signCount), signature: b.signature }, b.device));

  // ---- Authenticated routes ----
  const tokenOf = (req: Request) => /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1] ?? fail('AUTH_KEY_UNREGISTERED');
  const route = (method: 'get' | 'post' | 'put' | 'delete', path: string, fn: Handler) =>
    http[method](`/v1${path}`, (req: Request, res: Response, next: NextFunction) => {
      (async () => {
        const uid = await app.auth.authenticate(tokenOf(req));
        const b = { ...req.query, ...req.params, ...(Buffer.isBuffer(req.body) ? {} : req.body) };
        return fn(uid, b, req);
      })().then((r) => res.json(r ?? { ok: true }), next);
    });
const ids = (v: unknown): number[] => (Array.isArray(v) ? v : String(v).split(',')).map(Number);
  const dev = (req: Request) => String(req.headers['x-device'] ?? 'web');

  // Module 1 (cont.)
  route('post', '/auth/logout', (_u, _b, req) => app.auth.logout(tokenOf(req)));
  route('get', '/auth/sessions', (u) => app.auth.sessions(u));
  route('post', '/auth/terminateOthers', (_u, _b, req) => app.auth.terminateOthers(tokenOf(req)));
  route('post', '/auth/password', (u, b) => app.auth.setPassword(u, b.password, b.hint, b.currentPassword, b.recoveryEmail));
  route('delete', '/auth/sessions/:id', (_u, b, req) => app.auth.terminate(tokenOf(req), String(b.id)));
  route('post', '/auth/passkeys', (u, b) => app.auth.registerPasskey(u, b.id, b.publicKeyPem, b.name));
  route('post', '/account/ttl', (u, b) => app.auth.setAccountTtl(u, num(b.days)));

  // Module 2: profile, contacts, privacy
  route('get', '/users/:id', (u, b) => app.profile.getProfile(u, num(b.id)));
  route('post', '/profile', (u, b) => app.profile.updateProfile(u, b));
  route('post', '/profile/emojiStatus', (u, b) => app.profile.setEmojiStatus(u, b.emojiId ?? null));
  route('post', '/profile/username', (u, b) => app.profile.setUsername(u, b.username ?? null, b.peerId));
  route('post', '/profile/usernames/:username/toggle', (u, b) => app.profile.toggleCollectible(u, b.username, !!b.active, b.peerId));
  route('post', '/profile/usernames/order', (u, b) => app.profile.reorderUsernames(u, b.order ?? []));
  route('post', '/profile/photo', (u, b) => app.profile.setPhoto(u, b.data, !!b.isVideo, num(b.durationSec ?? 0)));
  route('post', '/profile/personalChannel', (u, b) => app.profile.setPersonalChannel(u, b.channelId == null ? null : num(b.channelId)));
  route('get', '/resolve/:username', (_u, b) => app.profile.resolveUsername(b.username));
  route('post', '/privacy/:key', (u, b) => app.profile.setPrivacy(u, b.key, b.base, b.always, b.never));
  route('post', '/contacts/:id', (u, b) => app.profile.addContact(u, num(b.id)));
  route('delete', '/contacts/:id', (u, b) => app.profile.deleteContact(u, num(b.id)));
  route('post', '/blocks/:id', (u, b) => app.profile.block(u, num(b.id)));
  route('delete', '/blocks/:id', (u, b) => app.profile.unblock(u, num(b.id)));
  route('post', '/settings', (u, b) => app.profile.setSettings(u, b));

  // Module 3: messages
  route('post', '/peers/:peer/messages', (u, b) => app.messages.send(u, num(b.peer), { ...b, scheduleDate: date(b.scheduleDate) }));
  route('get', '/peers/:peer/messages', (u, b) => app.messages.history(u, num(b.peer), { limit: b.limit && num(b.limit), offsetId: b.offsetId && num(b.offsetId) }));
  route('put', '/peers/:peer/messages/:id', (u, b) => app.messages.edit(u, num(b.peer), num(b.id), b.text, b.entities));
  route('post', '/peers/:peer/delete', (u, b) => app.messages.delete(u, num(b.peer), b.ids, b.revoke !== false));
  route('post', '/peers/:peer/forward', (u, b) => app.messages.forward(u, num(b.peer), b.ids, num(b.to), b));
  route('post', '/peers/:peer/read', (u, b) => app.messages.readHistory(u, num(b.peer), num(b.maxId)));
  route('post', '/peers/:peer/messages/:id/react', (u, b) => app.messages.react(u, num(b.peer), num(b.id), b.reactions ?? [], !!b.add));
  route('get', '/peers/:peer/messages/:id/reactions', async (u, b) => (await app.messages.readable(u, num(b.peer)), app.messages.reactions(num(b.peer), num(b.id))));
  route('post', '/peers/:peer/messages/:id/pin', (u, b) => app.messages.pin(u, num(b.peer), num(b.id), b.pinned !== false));
  route('get', '/peers/:peer/search', (u, b) => app.messages.search(u, num(b.peer), String(b.q ?? '')));
  route('post', '/peers/:peer/ttl', (u, b) => app.messages.setHistoryTtl(u, num(b.peer), num(b.seconds)));
  route('post', '/peers/:peer/messages/:id/translate', (u, b) => app.messages.translate(u, num(b.peer), b.ids ? ids(b.ids) : num(b.id), b.lang));
  route('post', '/peers/:peer/messages/:id/notSpam', (u, b) => app.messages.reportNotSpam(u, num(b.peer), num(b.id)));
  route('post', '/peers/:peer/typing', (u, b) => app.messages.setTyping(u, num(b.peer), b.action));
  route('post', '/saved/:id/tag', (u, b) => app.messages.tagSaved(u, num(b.id), b.tag, b.title));
  route('get', '/saved/tags/:tag', (u, b) => app.messages.savedByTag(u, String(b.tag)));
  route('get', '/search', (u, b) => app.messages.searchGlobal(u, String(b.q ?? '')));
  route('get', '/peers/:peer/scheduled', (u, b) => app.messages.scheduled(u, num(b.peer)));

  // Module 4: groups and channels
  route('post', '/groups', (u, b) => app.groups.createGroup(u, b.title, b.userIds ?? []));
  route('post', '/channels', (u, b) => app.groups.createChannel(u, b));
  route('get', '/peers/:peer', (u, b) => app.groups.info(u, num(b.peer)));
  route('post', '/peers/:peer/members', (u, b) => app.groups.addMember(u, num(b.peer), num(b.userId)));
  route('get', '/peers/:peer/members', (u, b) => app.groups.participants(u, num(b.peer)));
  route('post', '/peers/:peer/migrate', (u, b) => app.groups.migrate(u, num(b.peer)));
  route('post', '/join', (u, b) => app.groups.join(u, b));
  route('post', '/peers/:peer/leave', (u, b) => app.groups.leave(u, num(b.peer)));
  route('post', '/peers/:peer/invites', (u, b) => app.groups.exportInvite(u, num(b.peer), { ...b, expireAt: date(b.expireAt) }));
  route('post', '/peers/:peer/invites/revoke', (u, b) => app.groups.revokeInvite(u, num(b.peer), b.link));
  route('get', '/peers/:peer/joinRequests', (u, b) => app.groups.joinRequests(u, num(b.peer)));
  route('post', '/peers/:peer/joinRequests/:userId', (u, b) => app.groups.decideJoinRequest(u, num(b.peer), num(b.userId), !!b.approve));
  route('post', '/peers/:peer/admins/:userId', (u, b) => app.groups.editAdmin(u, num(b.peer), num(b.userId), num(b.rights), b.rank));
  route('post', '/peers/:peer/banned/:userId', (u, b) => app.groups.editBanned(u, num(b.peer), num(b.userId), num(b.rights), date(b.untilDate)));
  route('post', '/peers/:peer/defaultRights', (u, b) => app.groups.setDefaultRights(u, num(b.peer), num(b.rights)));
  route('post', '/peers/:peer/info', (u, b) => app.groups.editInfo(u, num(b.peer), b));
  route('post', '/peers/:peer/slowmode', (u, b) => app.groups.setSlowMode(u, num(b.peer), num(b.seconds)));
  route('post', '/peers/:peer/flags/:flag', (u, b) => app.groups.setFlag(u, num(b.peer), b.flag, !!b.on));
  route('post', '/peers/:peer/reactions', (u, b) => app.groups.setAvailableReactions(u, num(b.peer), b.reactions ?? null));
  route('post', '/peers/:peer/forum', (u, b) => app.groups.toggleForum(u, num(b.peer), !!b.on));
  route('post', '/peers/:peer/topics', (u, b) => app.groups.createTopic(u, num(b.peer), b.title, b.iconEmojiId));
  route('post', '/peers/:peer/topics/:topic/closed', (u, b) => app.groups.setTopicClosed(u, num(b.peer), num(b.topic), !!b.closed));
  route('post', '/peers/:peer/discussion', (u, b) => app.groups.linkDiscussion(u, num(b.peer), b.groupId ?? null));
  route('get', '/peers/:peer/adminLog', (u, b) => app.groups.adminLog(u, num(b.peer)));

  // Module 5: media, polls, stickers
  route('post', '/uploads', (u, b) => app.media.startUpload(u, num(b.totalParts)));
  http.put('/v1/uploads/:fileId/:part', (req, res, next) => {
    (async () => app.media.savePart(await app.auth.authenticate(tokenOf(req)), req.params.fileId, num(req.params.part), req.body as Buffer))().then((r) => res.json(r ?? { ok: true }), next);
  });
  route('post', '/uploads/:fileId/commit', (u, b) => app.media.commit(u, b.fileId, b));
  route('post', '/media', (u, b) => app.media.upload(u, Buffer.from(b.base64 ?? '', 'base64'), b));
  route('get', '/media/:id', async (u, b) => {
    const r: any = await app.media.download(u, num(b.id));
    return r && Buffer.isBuffer(r.bytes) ? { ...r, bytes: r.bytes.toString('base64') } : r;
  });
  route('post', '/media/location', (u, b) => app.media.location(u, b.lat, b.lng, b.livePeriod));
  route('post', '/peers/:peer/messages/:id/liveLocation', (u, b) => app.media.updateLiveLocation(u, num(b.peer), num(b.id), b.lat, b.lng));
  route('post', '/peers/:peer/messages/:id/liveLocation/stop', (u, b) => app.media.stopLiveLocation(u, num(b.peer), num(b.id)));
  route('post', '/media/contact', (u, b) => app.media.contact(u, b));
  route('post', '/polls', (u, b) => app.media.createPoll(u, { ...b, closeDate: date(b.closeDate) }));
  route('post', '/peers/:peer/messages/:id/vote', (u, b) => app.media.vote(u, num(b.peer), num(b.id), b.options ?? []));
  route('get', '/polls/:id', (u, b) => app.media.results(u, num(b.id)));
  route('post', '/polls/:id/close', (u, b) => app.media.closePoll(u, num(b.id)));
  route('post', '/media/:id/transcribe', (u, b) => app.media.transcribe(u, num(b.id)));
  route('post', '/media/paid', (u, b) => app.media.createPaidMedia(u, b.itemIds, num(b.stars)));
  route('post', '/gifs/:id', (u, b) => app.media.saveGif(u, num(b.id)));
  route('get', '/gifs', (u) => app.media.savedGifs(u));
  route('post', '/stickerSets', (u, b) => app.media.createStickerSet(u, b));
  route('get', '/stickerSets/:name', (_u, b) => app.media.stickerSet(b.name));

  // Module 6: secret chats (device-bound; device from X-Device header)
  route('post', '/secret', (u, b, req) => app.secret.request(u, dev(req), num(b.userId), b.gA));
  route('post', '/secret/:id/accept', (u, b, req) => app.secret.accept(u, dev(req), num(b.id), b.gB, b.keyFingerprint));
  route('post', '/secret/:id/messages', (u, b, req) => app.secret.send(u, dev(req), num(b.id), b.ciphertext));
  route('get', '/secret/:id/messages', (u, b, req) => app.secret.receive(u, dev(req), num(b.id)));
  route('post', '/secret/:id/ack', (u, b, req) => app.secret.ack(u, dev(req), num(b.id), num(b.maxQts)));
  route('post', '/secret/:id/discard', (u, b) => app.secret.discard(u, num(b.id)));
  route('post', '/secret/:id/ttl', (u, b, req) => app.secret.setTtl(u, dev(req), num(b.id), num(b.seconds)));
  route('post', '/secret/:id/screenshot', (u, b, req) => app.secret.screenshot(u, dev(req), num(b.id)));
  route('post', '/secret/:id/rekey', (u, b, req) => app.secret.requestRekey(u, dev(req), num(b.id), b.gA));
  route('post', '/secret/:id/rekey/accept', (u, b, req) => app.secret.acceptRekey(u, dev(req), num(b.id), b.gB, b.keyFingerprint));

  // Module 7: calls
  route('post', '/calls', (u, b) => app.calls.request(u, num(b.userId), b.gAHash, !!b.video));
  route('post', '/calls/:id/accept', (u, b) => app.calls.accept(u, num(b.id), b.gB));
  route('post', '/calls/:id/confirm', (u, b) => app.calls.confirm(u, num(b.id), b.gA, b.keyFingerprint));
  route('post', '/calls/:id/discard', (u, b) => app.calls.discard(u, num(b.id), b.reason));
  route('post', '/calls/:id/heartbeat', (u, b) => app.calls.heartbeat(u, num(b.id)));
  route('get', '/peers/:peer/stats', (u, b) => app.groups.getStats(u, num(b.peer)));
  route('get', '/peers/:peer/groupCall/rtmp', (u, b) => app.calls.getRtmpUrl(u, num(b.peer), b.revoke === 'true' || b.revoke === true));
  route('post', '/groupCalls/:id/present', (u, b) => app.calls.present(u, num(b.id), b.on !== false));
  route('post', '/peers/:peer/groupCall', (u, b) => app.calls.createGroupCall(u, num(b.peer), { ...b, scheduleDate: date(b.scheduleDate) }));
  route('post', '/groupCalls/:id/join', (u, b) => app.calls.joinGroupCall(u, num(b.id), b));
  route('post', '/groupCalls/:id/mute/:userId', (u, b) => app.calls.setMuted(u, num(b.id), num(b.userId), !!b.muted));
  route('post', '/groupCalls/:id/leave', (u, b) => app.calls.leaveGroupCall(u, num(b.id)));
  route('post', '/groupCalls/:id/end', (u, b) => app.calls.endGroupCall(u, num(b.id)));
  route('get', '/groupCalls/:id/participants', (_u, b) => app.calls.groupCallParticipants(num(b.id)));

  // Module 8: chat list and folders
  route('get', '/dialogs', (u, b) => app.folders.dialogs(u, b.folder ? num(b.folder) : 0));
  route('get', '/filters', (u) => app.folders.filters(u));
  route('post', '/filters', (u, b) => app.folders.saveFilter(u, b));
  route('delete', '/filters/:id', (u, b) => app.folders.deleteFilter(u, num(b.id)));
  route('get', '/filters/:id/dialogs', (u, b) => app.folders.dialogsInFilter(u, num(b.id)));
  route('post', '/dialogs/:peer/pin', (u, b) => app.folders.pin(u, num(b.peer), b.pinned !== false));
  route('post', '/dialogs/:peer/archive', (u, b) => app.folders.archive(u, num(b.peer), b.archived !== false));
  route('post', '/dialogs/:peer/mute', (u, b) => app.folders.mute(u, num(b.peer), date(b.until) ?? null));
  route('post', '/filters/:id/export', (u, b) => app.folders.exportChatlist(u, num(b.id)));
  route('post', '/chatlists/:slug/join', (u, b) => app.folders.joinChatlist(u, b.slug));

  // Module 9: stories, boosts, giveaways
  route('post', '/stories', (u, b) => app.stories.post(u, b));
  route('get', '/stories', (u) => app.stories.feed(u));
  route('get', '/stories/:id', (u, b) => app.stories.view(u, num(b.id)));
  route('post', '/peers/:peer/boost', (u, b) => app.stories.boost(u, num(b.peer), b.slot));
  route('get', '/peers/:peer/boosts', (u, b) => app.stories.channelBoostStatus(u, num(b.peer)));
  route('post', '/peers/:peer/giveaways', (u, b) => app.stories.createGiveaway(u, num(b.peer), { ...b, untilDate: date(b.untilDate) }));

  // Module 10: bots (user side)
  route('post', '/bots', (u, b) => app.bots.create(u, b.name, b.username));
  route('post', '/bots/:id/token', (u, b) => app.bots.revokeToken(u, num(b.id)));
  route('post', '/bots/:id/privacy', (u, b) => app.bots.setPrivacyMode(u, num(b.id), !!b.on));
  route('post', '/peers/:peer/messages/:id/callback', (u, b) => app.bots.pressButton(u, num(b.peer), num(b.id), b.data));
  route('post', '/inline', (u, b) => app.bots.inlineQuery(u, b.bot, b.query ?? ''));
  route('get', '/inline/:queryId', async (_u, b) => app.bots.inlineResults(b.queryId));
  route('post', '/peers/:peer/inline', (u, b) => app.bots.sendInlineResult(u, num(b.peer), num(b.botId), b.text));

  // Module 11: payments and business
  route('get', '/stars', async (u) => ({ balance: await app.payments.balance(u), transactions: await app.payments.transactions(u) }));
  route('post', '/premium', (u, b) => app.payments.buyPremium(u, b.store, b.receipt));
  route('post', '/stars', (u, b) => app.payments.buyStars(u, b.store, b.receipt));
  route('post', '/stars/withdraw', (u, b) => app.payments.withdraw(u, num(b.amount)));
  route('post', '/invoices/pay', (u, b) => app.payments.payInvoice(u, b.slug));
  route('post', '/peers/:peer/messages/:id/paidReaction', (u, b) => app.payments.sendPaidReaction(u, num(b.peer), num(b.id), num(b.stars)));
  route('post', '/media/:id/purchase', (u, b) => app.payments.purchasePaidMedia(u, num(b.id)));
  route('get', '/peers/:peer/sponsored', (u, b) => app.payments.sponsoredFor(u, num(b.peer)));
  route('post', '/sponsored/hide', (u, b) => app.payments.toggleHideSponsored(u, b.hide !== false));
  route('get', '/business', (u) => app.business.profile(u));
  route('post', '/business/hours', (u, b) => app.business.setBusinessHours(u, b.hours, b.timeZone));
  route('post', '/business/location', (u, b) => app.business.setLocation(u, b.address, b.lat, b.lng));
  route('post', '/business/greeting', (u, b) => app.business.setGreeting(u, b.greeting ?? null));
  route('post', '/business/away', (u, b) => app.business.setAwayMessage(u, b.away ?? null));
  route('post', '/business/quickReplies', (u, b) => app.business.saveQuickReply(u, b.shortcut, b.messages));
  route('get', '/business/quickReplies', (u) => app.business.quickReplies(u));
  route('post', '/peers/:peer/quickReply', (u, b) => app.business.sendQuickReply(u, num(b.peer), b.shortcut));
  route('post', '/business/bot', (u, b) => app.business.connectBot(u, b.botId ?? null, !!b.canReply));

  // ---- Bot API: /bot<token>/<method>, params from query or JSON body ----
  const botMethods: Record<string, (botId: number, p: any, token: string) => Promise<unknown>> = {
    getMe: (id) => app.bots.getMe(id),
    sendMessage: (id, p) => app.bots.sendMessage(id, num(p.chat_id), p.text, p.reply_markup),
    getUpdates: (id, p) => app.bots.getUpdates(id, p.offset ? num(p.offset) : 0, p.limit ? num(p.limit) : 100),
    setWebhook: async (id, p) => (await app.bots.setWebhook(id, p.url ?? '', p.secret_token), true),
    deleteWebhook: async (id) => (await app.bots.setWebhook(id, ''), true),
    setMyCommands: async (id, p) => (await app.bots.setCommands(id, p.commands ?? [], p.scope ?? 'default'), true),
    getMyCommands: (id, p) => app.bots.getCommands(id, p.scope ?? 'default'),
    answerCallbackQuery: async (_id, p) => (await app.bots.answerCallbackQuery(num(p.user_id), p.callback_query_id, p.text, !!p.show_alert), true),
    answerInlineQuery: async (_id, p) => (await app.bots.answerInlineQuery(p.inline_query_id, p.results ?? []), true),
    createInvoiceLink: (id, p) => app.payments.createInvoiceLink(id, p.title, p.payload, num(p.prices?.[0]?.amount ?? p.amount)),
    refundStarPayment: async (id, p) => (await app.payments.refund(id, num(p.user_id), num(p.telegram_payment_charge_id)), true),
    replyAsBusiness: (id, p) => app.business.botReply(id, num(p.business_connection_id), num(p.chat_id), p.text),
    validateWebAppData: async (_id, p, token) => app.bots.validateInitData(token, p.init_data),
  };
  http.all('/bot:token/:method', (req, res) => {
    (async () => {
      const fn = botMethods[req.params.method] ?? fail('METHOD_NOT_FOUND');
      const botId = await app.bots.authenticate(req.params.token);
      return fn(botId, { ...req.query, ...(Buffer.isBuffer(req.body) ? {} : req.body) }, req.params.token);
    })().then(
      (result) => res.json({ ok: true, result }),
      (e) => {
        const status = e instanceof DomainError ? e.status : 500;
        res.status(status).json({ ok: false, error_code: status, description: e instanceof DomainError ? `${e.code}${e.detail ? `: ${e.detail}` : ''}` : 'Internal Server Error' });
      },
    );
  });

  // ---- DomainError -> HTTP status ----
  http.use((e: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (e instanceof DomainError) return res.status(e.status).json({ error: e.code, detail: e.detail });
    console.error(e);
    res.status(500).json({ error: 'INTERNAL' });
  });
  return http;
}
