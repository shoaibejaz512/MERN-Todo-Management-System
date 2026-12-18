import Session from "../models/user.session.model.js";

export const revokeUserSessions = async ({
  userId,
  excludeSessionId = null,
}) => {
  const now = new Date();

  const filter = {
    user: userId,
    revokedAt: null,
    expiresAt: { $gt: now },
  };

  // Preserve the current session when requested.
  if (excludeSessionId) {
    filter._id = { $ne: excludeSessionId };
  }

  const result = await Session.updateMany(filter, {
    $set: {
      revokedAt: now,
    },
  });

  return {
    revokedCount: result.modifiedCount,
    revokedAt: now,
  };
};
