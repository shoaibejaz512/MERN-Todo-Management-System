import mongoose from "mongoose";

const { Schema, model, models } = mongoose;

// ============================================
// 1. ACTIVITY ENUMS
// ============================================

export const USER_ACTIVITY_CATEGORIES = [
  "ACCOUNT",
  "SECURITY",
  "AUTHENTICATION",
  "EMAIL",
  "COLLABORATION",
  "SETTINGS",
  "DATA",
  "SYSTEM",
];

export const USER_ACTIVITY_EVENTS = [
  // ACCOUNT
  "ACCOUNT_CREATED",
  "ACCOUNT_UPDATED",
  "PROFILE_UPDATED",
  "PROFILE_IMAGE_UPDATED",
  "ACCOUNT_DELETION_REQUESTED",
  "ACCOUNT_DELETED",
  "ACCOUNT_RESTORED",

  // AUTHENTICATION
  "LOGIN_SUCCESS",
  "LOGIN_FAILED",
  "LOGOUT",
  "SESSION_CREATED",
  "SESSION_REVOKED",
  "ALL_SESSIONS_REVOKED",

  // SECURITY
  "PASSWORD_RESET_REQUESTED",
  "PASSWORD_RESET_COMPLETED",
  "PASSWORD_CHANGED",
  "PASSWORD_CHANGE_FAILED",
  "MFA_ENABLED",
  "MFA_DISABLED",
  "MFA_VERIFIED",
  "RECOVERY_CODES_REGENERATED",
  "SUSPICIOUS_LOGIN_DETECTED",

  // EMAIL
  "EMAIL_VERIFICATION_REQUESTED",
  "EMAIL_VERIFIED",
  "EMAIL_CHANGE_REQUESTED",
  "EMAIL_CHANGED",

  // COLLABORATION
  "TASK_INVITATION_SENT",
  "TASK_INVITATION_ACCEPTED",
  "TASK_INVITATION_REJECTED",
  "TASK_MEMBER_JOINED",
  "TASK_MEMBER_LEFT",
  "TASK_MEMBER_REMOVED",
  "TASK_MEMBER_ROLE_CHANGED",

  // SETTINGS
  "ACCOUNT_SETTINGS_UPDATED",
  "NOTIFICATION_SETTINGS_UPDATED",

  // DATA
  "DATA_EXPORT_REQUESTED",
  "DATA_EXPORT_COMPLETED",
  "DATA_EXPORT_FAILED",

  // SYSTEM
  "SYSTEM_ACTION",
];

export const USER_ACTIVITY_ENTITY_TYPES = [
  "USER",
  "SESSION",
  "SECURITY_EVENT",
  "EMAIL",
  "SOLO_TASK",
  "GROUP_TASK",
  "SUBTASK",
  "INVITATION",
  "DATA_EXPORT",
  "SETTINGS",
  "OTHER",
];


const activityUserSnapshotSchema = new Schema(
  {
    userId: {
      type: Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },

    name: {
      type: String,
      required: true,
      trim: true,
      maxlength: 100,
    },

    profileImage: {
      type: String,
      default: null,
      maxlength: 2048,
    },
  },
  {
    _id: false,
  }
);


// ============================================
// 2. USER ACTIVITY SCHEMA
// ============================================

const userActivitySchema = new Schema(
  {
    // Whose history timeline contains this record?
    userId: {
      type: Schema.Types.ObjectId,
      ref: "User",
      required: true,
      immutable: true,
      index: true,
    },

    // Who performed this action?
    // Null means the action was performed by the system.
    actorUserId: {
      type: Schema.Types.ObjectId,
      ref: "User",
      default: null,
      immutable: true,
    },

    // Another user affected by this action.
    // Example: a user invited to a collaborative task.
    targetUserId: {
      type: Schema.Types.ObjectId,
      ref: "User",
      default: null,
      immutable: true,
    },

    // Activity classification
    category: {
      type: String,
      enum: USER_ACTIVITY_CATEGORIES,
      required: true,
      immutable: true,
    },

    // Exact activity performed
    event: {
      type: String,
      enum: USER_ACTIVITY_EVENTS,
      required: true,
      immutable: true,
    },

    // Human-readable description.
    // Generate this on the backend, never trust client input.
    description: {
      type: String,
      required: true,
      trim: true,
      maxlength: 300,
      immutable: true,
    },

    // Did the operation succeed?
    status: {
      type: String,
      enum: ["SUCCESS", "FAILED", "BLOCKED"],
      default: "SUCCESS",
      immutable: true,
    },

    // Identity of the user who performed the action
    actorSnapshot: {
      type: activityUserSnapshotSchema,
      default: null,
      immutable: true,
    },

    // Identity of the user affected by the action
    targetSnapshot: {
      type: activityUserSnapshotSchema,
      default: null,
      immutable: true,
    },

    // Related resource
    entity: {
      type: {
        type: String,
        enum: USER_ACTIVITY_ENTITY_TYPES,
        default: "OTHER",
      },

      id: {
        type: Schema.Types.ObjectId,
        default: null,
      },
    },

    // Additional structured information.
    // Only allowlisted, non-sensitive information belongs here.
    metadata: {
      type: Schema.Types.Mixed,
      default: () => ({}),
      immutable: true,
    },

    // Request correlation
    requestId: {
      type: String,
      default: null,
      maxlength: 128,
      immutable: true,
    },

    // Session associated with the action
    sessionId: {
      type: Schema.Types.ObjectId,
      default: null,
      immutable: true,
    },

    // Where did this action originate?
    source: {
      type: String,
      enum: ["USER", "API", "SYSTEM", "WORKER"],
      default: "API",
      immutable: true,
    },

    // Who can see this activity?
    visibility: {
      type: String,
      enum: ["PRIVATE", "SHARED"],
      default: "PRIVATE",
      immutable: true,
    },

    // Prevent duplicate records during retries.
    idempotencyKey: {
      type: String,
      default: null,
      maxlength: 200,
      immutable: true,
    },

    // Event occurrence time
    occurredAt: {
      type: Date,
      default: Date.now,
      immutable: true,
    },
  },
  {
    versionKey: false,
    timestamps: {
      createdAt: true,
      updatedAt: false,
    },
    strict: true,
    minimize: false,
  }
);

// ============================================
// 3. INDEXES
// ============================================

// Main user history pagination
userActivitySchema.index({
  userId: 1,
  occurredAt: -1,
  _id: -1,
});

// Filter history by category
userActivitySchema.index({
  userId: 1,
  category: 1,
  occurredAt: -1,
  _id: -1,
});

// Filter history by event
userActivitySchema.index({
  userId: 1,
  event: 1,
  occurredAt: -1,
});

// Find activities related to an entity
userActivitySchema.index({
  "entity.type": 1,
  "entity.id": 1,
  occurredAt: -1,
});

// Find activities performed by a user
userActivitySchema.index({
  actorUserId: 1,
  occurredAt: -1,
});

// Prevent duplicate activity records
userActivitySchema.index(
  {
    userId: 1,
    idempotencyKey: 1,
  },
  {
    unique: true,
    partialFilterExpression: {
      idempotencyKey: { $type: "string" },
    },
  }
);

// ============================================
// 4. EXPORT MODEL
// ============================================

const UserActivity =
  models.UserActivity || model("UserActivity", userActivitySchema);

export default UserActivity;
