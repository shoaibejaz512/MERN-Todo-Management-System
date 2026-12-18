import { invalidateCacheWithAudit } from "../service/cacheInvalidationAudit.service.js";


// TODO: we are going to use this function in the future for cache invalidation with audit logging inside our controllers. This function will help us to invalidate cache and log the audit information in the database. It will also handle any errors that may occur during the process and return a success or failure response accordingly.

export const invalidateCacheSafely = async ({
  keys,
  event,
  entityType,
  entityId,
  actorId,
}) => {
  try {
    const result = await invalidateCacheWithAudit({
      keys,
      event,
      entityType,
      entityId,
      actorId,
    });

    if (!result.success) {
      console.error(`[CACHE] Invalidation failed: ${event}`);
    }

    return result;
  } catch (error) {
    console.error(`[CACHE] ${event} error:`, error.message);

    return {
      success: false,
      error: error.message,
    };
  }
};
