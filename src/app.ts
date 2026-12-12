import type { Db } from './infra/db.js';
import { type Clock, systemClock } from './infra/clock.js';
import { UpdateBus } from './infra/bus.js';
import { type Gateways, devGateways } from './infra/gateways.js';
import type { Ctx } from './services/context.js';
import { AuthService } from './services/auth.js';
import { ProfileService } from './services/profile.js';
import { MessageService } from './services/messages.js';
import { GroupService } from './services/groups.js';
import { MediaService } from './services/media.js';
import { SecretChatService } from './services/secret.js';
import { CallService } from './services/calls.js';
import { FolderService } from './services/folders.js';
import { StoryService } from './services/stories.js';
import { BotService } from './services/bots.js';
import { PaymentService } from './services/payments.js';
import { BusinessService } from './services/business.js';

/** Composition root: one Ctx shared by all services; bots and business register message hooks. */
export function buildApp(o: { db: Db; clock?: Clock; gw?: Gateways }) {
  const gw = o.gw ?? devGateways();
  const ctx: Ctx = { db: o.db, clock: o.clock ?? systemClock, bus: new UpdateBus(gw.push, (fn) => o.db.afterCommit(fn)), gw, hooks: { onMessage: [] } };
  const messages = new MessageService(ctx);
  const groups = new GroupService(ctx, messages);
  const bots = new BotService(ctx, messages);
  const app = {
    ctx,
    auth: new AuthService(ctx),
    profile: new ProfileService(ctx),
    messages,
    groups,
    media: new MediaService(ctx, messages),
    secret: new SecretChatService(ctx),
    calls: new CallService(ctx, messages),
    folders: new FolderService(ctx, groups),
    stories: new StoryService(ctx),
    bots,
    payments: new PaymentService(ctx, bots),
    business: new BusinessService(ctx, messages, bots),
  };
  return { ...app, runJobs: () => runJobs(app) };
}

export type App = ReturnType<typeof buildApp>;

/** Background jobs (SRS: scheduled messages, auto-delete, account TTL, giveaways, unanswered calls, webhook retries). */
async function runJobs(a: Omit<App, 'runJobs'>): Promise<Record<string, unknown>> {
  return {
    published: await a.messages.publishDue(),
    purged: await a.messages.purgeExpired(),
    deletedAccounts: await a.auth.deleteInactive(),
    giveaways: (await a.stories.drawDue()).length,
    missedCalls: await a.calls.expireRinging(),
    webhooks: await a.bots.retryWebhooks(),
  };
}
