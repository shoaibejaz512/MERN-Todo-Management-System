export const soloArchiveKey = (taskId) => `solo:archive:${taskId}`; // TODO: we can use this key to store the archived solo tasks for a user. This will help us to keep track of the archived tasks and also to restore them if needed.

export const soloArchiveListKey = () => `solo:archive:list`; // TODO: we can use this key to store the list of archived solo tasks for a user. This will help us to keep track of the archived tasks and also to restore them if needed.

export const soloDeletedKey = (taskId) => `solo:deleted:${taskId}`; // TODO: we can use this key to store the deleted solo tasks for a user. This will help us to keep track of the deleted tasks and also to restore them if needed.

export const soloDeletedListKey = () => `solo:deleted:list`; // TODO: we can use this key to store the list of deleted solo tasks for a user. This will help us to keep track of the deleted tasks and also to restore them if needed.

export const soloTaskKey = (taskId) => `solo:task:${taskId}`;

export const soloTasksKey = () =>  `solo:tasks`

export const soloProgressKey = (taskId) => `solo:progress:${taskId}`;

export const subTaskKey = (subTaskId) => `subtask:${subTaskId}`;

export const subTaskProgressKey = (taskId) => `subtask:progress:${taskId}`;

export const subTaskStatsKey = (taskId) => `subtask:stats:${taskId}`;

export const groupTaskKey = (taskId) => `group:task:${taskId}`;

export const groupProgressKey = (taskId) => `group:progress:${taskId}`;

export const groupHistoryKey = (taskId) => `group:history:${taskId}`;

export const userKey = (userId) => `user:profile:${userId}`;

export const usersKey = (page, limit, search) =>
  `users:profile:${page}:${limit}:${search}`;

export const emailVerificationOtpKey = (email) => `email:otp:${email}`;

export const passwordResetOtpKey = (email) => `password:otp:${email}`;

export const updateEmailOtp = (id) => `email:update:${id}`;

export const userStatsKey = (userId) => `user:stats:${userId}`;

export const userActivityKey = (userId, page, limit, type) =>
  `user:activity:${userId}:` +
  `page:${page}:` +
  `limit:${limit}:` +
  `type:${type}`;

export const userSessionKey = (userId) => `user:session:${userId}`;

export const userNotificationKey = (userId, page, limit) =>
  `user:notifications:${userId}:${page}:${limit}`;

export const userNotificationVersionKey = (userId) =>
  `user:notifications:version:${userId}`;

export const userNotificationVersionedKey = (userId, page, limit, version) =>
  `user:notifications:${userId}:v${version}:page:${page}:limit:${limit}`;



// * ============================= REDIS KEYS FOR SOLOTODO==========================
