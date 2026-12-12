/** Limits and bitmasks behind the business rules (SRS section 5). Pairs are [free, premium]. */
const GB = 1024 ** 3;

export const LIMITS = {
  text: 4096,
  caption: [1024, 4096],
  bio: [70, 140],
  editWindowSec: 48 * 3600,
  codeTtlSec: 300,
  codeAttempts: 5,
  codesPerHour: 5,
  freshSessionSec: 24 * 3600,
  basicGroup: 200,
  supergroup: 200_000,
  channels: [500, 1000],
  folders: [10, 30],
  folderPeers: [100, 200],
  pinnedDialogs: [5, 10],
  partBytes: 512 * 1024,
  fileBytes: [2 * GB, 4 * GB],
  savedGifs: [200, 400],
  reactions: [1, 3],
  pollOptionsMin: 2,
  pollOptions: [10, 12],
  transcribePerWeek: 2,
  storiesPerDay: [3, 100],
  storyCaption: [200, 2048],
  boostsPerUser: [0, 4],
  quickReplies: 100,
  quickReplyMessages: 20,
  botsPerOwner: 20,
  sponsoredMinSubscribers: 1000,
  starsMin: 1,
  starsMax: 2500,
  historyTtl: [0, 86400, 604800, 2678400],
  storyHours: [6, 12, 24, 48],
  scheduleMaxDays: 365,
  restrictMinSec: 30,
  restrictMaxDays: 366,
  webhookMaxAttempts: 5,
  initDataMaxAgeSec: 86400,
  callRingSec: 45,
  uploadParts: [4000, 8000],
  scheduledPerPeer: 100,
  scheduleMinSec: 60,
  typingSec: 6,
  liveLocationSec: [900, 3600, 28800, 0x7fffffff],
  secretTtlMax: 604800,
  rekeyMessages: 100,
  rekeySec: 7 * 86400,
  antispamMin: 200,
  statsMin: 500,
  groupCallVideo: 1000,
  webhookPorts: [443, 80, 88, 8443],
  withdrawHoldDays: 21,
  awayEverySec: 3 * 3600,
  boostDays: 365,
  profileVideoSec: 10,
} as const;

export const pick = (premium: boolean, p: readonly [number, number]): number => p[premium ? 1 : 0];

/** Admin rights bitmask (chatAdminRights). */
export const ADMIN = {
  CHANGE_INFO: 1, POST: 2, EDIT: 4, DELETE: 8, BAN: 16, INVITE: 32, PIN: 64,
  ADD_ADMINS: 128, ANONYMOUS: 256, MANAGE_CALL: 512, MANAGE_TOPICS: 1024, POST_STORIES: 2048, ALL: 4095,
} as const;

/** Banned rights bitmask (chatBannedRights). VIEW set = kicked. */
export const BANNED = { VIEW: 1, SEND: 2, SEND_MEDIA: 4, SEND_POLLS: 8, INVITE: 16, PIN: 32, CHANGE_INFO: 64 } as const;

/** Dialog filter (folder) flags. */
export const FILTER = {
  CONTACTS: 1, NON_CONTACTS: 2, GROUPS: 4, BROADCASTS: 8, BOTS: 16,
  EXCLUDE_MUTED: 32, EXCLUDE_READ: 64, EXCLUDE_ARCHIVED: 128,
} as const;

/** Boosts needed for channel level 1, 2, 3 and so on. */
export const BOOST_LEVELS = [1, 3, 7, 15, 30, 50, 75, 100, 150, 200];
export const boostLevel = (boosts: number): number => BOOST_LEVELS.filter((t) => boosts >= t).length;
