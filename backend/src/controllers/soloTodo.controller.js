import { SingleTodo } from "../models/singleTodo.model.js";
import ApiResponse from "../utils/apiResponseHandler.js";
import todoAIService from "../service/ai.service.js";
import mongoose from "mongoose";
import { User } from "../models/user.model.js";
import { Notification } from "../models/notification.model.js";
import { TaskActivity } from "../models/taskactivity.model.js";
import { Invite } from "../models/invite.model.js";
import { io } from "../../server.js";
import { Comment } from "../models/comment.model.js";

// controllers/todo.controller.js

import { invalidateCacheWithAudit } from "../service/cacheInvalidationAudit.service.js";
import { invalidateCacheSafely } from "../utils/cacheInvalidation.js";
import {
  soloTaskKey,
  soloProgressKey,
  soloTasksKey,
  soloArchiveKey,
  soloArchiveListKey,
  soloDeletedKey,
} from "../utils/chacheKeys.js";
import { getCache, setCache } from "../service/redis/redis.service.js";
import { green } from "colorette";

// MongoDB task update successful hone ke baad:

// Iske baad apna existing success response bhejo.

export const createSoloTodo = async (req, res) => {
  const session = await mongoose.startSession();

  try {
    const { title, description, priority, estimatedHours, deadline, tags } =
      req.body;

    if (!title || !description || !deadline) {
      return res
        .status(400)
        .json(
          new ApiResponse(
            400,
            null,
            "Title, description and deadline are required",
            false
          )
        );
    }

    const userId = req.user.userId;

    let todo;
    let user;
    let notification;

    await session.withTransaction(async () => {
      // ==========================================
      // STEP 1: CREATE TODO
      // ==========================================
      todo = await SingleTodo.create(
        {
          title,
          description,
          priority,
          estimatedHours,
          deadline,
          tags,
          createdBy: userId,
          source: "manual",

          participants: [
            {
              user: userId,
              role: "owner",
            },
          ],
        },
        { session }
      );

      // ==========================================
      // STEP 2: CREATE TASK ACTIVITY
      // ==========================================
      await TaskActivity.create(
        [
          {
            todo: todo._id,
            actor: userId,
            targetUser: null,
            type: "TASK_CREATED",
            message: "A new task was created.",
            metadata: {
              extra: {
                title: todo.title,
                source: todo.source,
              },
            },
          },
        ],
        { session }
      );

      // ==========================================
      // STEP 3: CREATE NOTIFICATION
      // ==========================================
      notification = await Notification.create(
        {
          user: userId,
          sender: userId,
          type: "TASK_CREATED",
          title: "Task Created",
          message: "You have created a new task",
          todo: todo._id,
          isRead: false,
        },
        { session }
      );

      // ==========================================
      // STEP 4: UPDATE USER
      // ==========================================
      user = await User.findByIdAndUpdate(
        userId,
        {
          $addToSet: {
            singleTasks: todo._id,
          },
        },
        {
          new: true,
          session,
        }
      );

      // ==========================================
      // STEP 5: CHECK USER
      // ==========================================
      if (!user) {
        throw new Error("User not found");
      }
    });

    // ==========================================
    // STEP 6: EMIT SOCKET EVENT
    // ==========================================
    io.to(`user:${userId.toString()}`).emit("notification", notification);

    return res
      .status(201)
      .json(new ApiResponse(201, todo, "Todo created successfully", true));
  } catch (error) {
    return res
      .status(500)
      .json(new ApiResponse(500, null, error.message, false));
  } finally {
    await session.endSession();
  }
};

export const generateAITodo = async (req, res) => {
  try {
    const { prompt } = req.body;

    if (!prompt) {
      return res.status(400).json({
        success: false,
        message: "Prompt is required",
      });
    }

    const todo = await todoAIService.generateSingleTodo(prompt);
    return res
      .status(200)
      .json(new ApiResponse(200, todo, "Todo Generated Successfully", true));
  } catch (error) {
    return res
      .status(500)
      .json(new ApiResponse(500, null, error.message, false));
  }
};
export const saveAITodo = async (req, res) => {
  // Start a MongoDB session so all related DB operations
  // can be committed or rolled back together.
  const session = await mongoose.startSession();

  try {
    const { title, description, priority, estimatedHours, deadline, tags } =
      req.body;

    // -----------------------------------------
    // 1. Validate required fields
    // -----------------------------------------
    if (!title || !description) {
      return res
        .status(400)
        .json(
          new ApiResponse(
            400,
            null,
            "Title and description are required",
            false
          )
        );
    }

    const userId = req.user.userId;

    // These variables will hold the documents
    // created inside the transaction.
    let todo;
    let activity;
    let notification;

    // -----------------------------------------
    // 2. Start transaction
    // -----------------------------------------
    await session.withTransaction(async () => {
      // -----------------------------------------
      // 3. Create AI Todo
      // -----------------------------------------
      todo = await SingleTodo.create(
        [
          {
            title,
            description,
            priority,
            estimatedHours,
            deadline,
            tags,
            createdBy: userId,
            participants: [
              {
                user: userId,
                role: "owner",
              },
            ],
            // This identifies that the task
            // was generated/saved through AI.
            source: "ai",
          },
        ],
        { session }
      );

      // create() with an array returns an array
      // when used with a session.
      todo = todo[0];

      if (!todo) {
        throw new Error("Failed to save AI Todo");
      }

      // -----------------------------------------
      // 4. Add Todo reference to User
      // -----------------------------------------
      const user = await User.findByIdAndUpdate(
        userId,
        {
          $addToSet: {
            singleTasks: todo._id,
          },
        },
        {
          new: true,
          session,
        }
      );

      if (!user) {
        throw new Error("User not found");
      }

      // -----------------------------------------
      // 5. Create task activity
      // -----------------------------------------
      const activityResult = await TaskActivity.create(
        [
          {
            todo: todo._id,
            actor: userId,
            targetUser: null,

            type: "TASK_CREATED",

            message: "A new AI task was created.",

            metadata: {
              extra: {
                title: todo.title,
                source: todo.source,
              },
            },
          },
        ],
        { session }
      );

      // create() returns an array when passed
      // an array of documents.
      activity = activityResult[0];

      if (!activity) {
        throw new Error("Failed to create task activity");
      }

      // -----------------------------------------
      // 6. Create notification
      // -----------------------------------------
      const notificationResult = await Notification.create(
        [
          {
            user: userId,
            sender: userId,

            type: "TASK_CREATED",

            title: "AI Task Created",

            message: "You have created a new AI task.",

            todo: todo._id,

            isRead: false,
          },
        ],
        { session }
      );

      notification = notificationResult[0];

      if (!notification) {
        throw new Error("Failed to create notification");
      }

      // -----------------------------------------
      // IMPORTANT:
      // Do NOT emit Socket.io events here.
      //
      // The transaction may still rollback.
      // We emit events only after the transaction
      // successfully commits.
      // -----------------------------------------
    });

    // -----------------------------------------
    // 7. Transaction successfully committed
    // -----------------------------------------

    // Send real-time task activity to the user
    // only after the database transaction succeeds.
    io.to(`user:${userId.toString()}`).emit("taskActivity", activity);

    // Send real-time notification to the user.
    io.to(`user:${userId.toString()}`).emit("notification", notification);

    // -----------------------------------------
    // 8. Send successful response
    // -----------------------------------------
    return res
      .status(201)
      .json(new ApiResponse(201, todo, "AI Todo saved successfully", true));
  } catch (error) {
    // -----------------------------------------
    // Transaction will automatically rollback
    // if an error is thrown inside withTransaction.
    // -----------------------------------------

    console.error("saveAITodo Error:", error);

    return res
      .status(500)
      .json(
        new ApiResponse(
          500,
          null,
          error.message || "Failed to save AI Todo",
          false
        )
      );
  } finally {
    // Always close the MongoDB session.
    await session.endSession();
  }
};
export const updateTask = async (req, res) => {
  const session = await mongoose.startSession();

  try {
    const { id } = req.params;

    const {
      title,
      description,
      priority,
      estimatedHours,
      deadline,
      tags,
      status,
    } = req.body;

    const userId = req.user.userId;

    // ==========================================
    // STEP 1: Validate MongoDB Task ID
    // ==========================================

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res
        .status(400)
        .json(new ApiResponse(400, null, "Invalid task ID", false));
    }

    let todo;
    let createdActivities = [];
    let notifications = [];

    // ==========================================
    // STEP 2: Start MongoDB Transaction
    // ==========================================

    await session.withTransaction(async () => {
      // ==========================================
      // STEP 3: Find Task
      // ==========================================

      todo = await SingleTodo.findOne({
        _id: id,
        isDeleted: false,
        isArchived: false,
      }).session(session);

      if (!todo) {
        throw new Error("Task not found");
      }

      // ==========================================
      // STEP 4: Determine Task Type
      //
      // Personal Task:
      // participants does not exist or is empty.
      //
      // Collaborative Task:
      // participants contains one or more users.
      // ==========================================

      const isCollaborative =
        Array.isArray(todo.participants) && todo.participants.length > 0;

      // ==========================================
      // STEP 5: Find Current User Participant
      // ==========================================

      const participant = isCollaborative
        ? todo.participants.find(
            (participant) => participant.user.toString() === userId.toString()
          )
        : null;

      // ==========================================
      // STEP 6: Determine User Role
      // ==========================================

      let userRole = null;

      // Task creator is always the owner
      if (todo.createdBy.toString() === userId.toString()) {
        userRole = "owner";
      }

      // Collaborative participant
      else if (participant) {
        userRole = participant.role;
      }

      // ==========================================
      // STEP 7: Authorization
      // ==========================================

      if (!userRole) {
        throw new Error("You are not a participant of this task");
      }

      // ==========================================
      // PERSONAL TASK
      //
      // Only owner can update personal task.
      // ==========================================

      if (!isCollaborative && userRole !== "owner") {
        throw new Error("You do not have permission to update this task");
      }

      // ==========================================
      // COLLABORATIVE TASK
      //
      // Viewer cannot update anything.
      // ==========================================

      if (isCollaborative && userRole === "viewer") {
        throw new Error("You do not have permission to update this task");
      }

      // ==========================================
      // STEP 8: Prepare Activities
      // ==========================================

      const activities = [];

      // ==========================================
      // TITLE
      //
      // Personal:
      // Owner
      //
      // Collaborative:
      // Owner + Editor
      // ==========================================

      if (title !== undefined && title !== todo.title) {
        if (isCollaborative && userRole !== "owner" && userRole !== "editor") {
          throw new Error("You do not have permission to update the title");
        }

        activities.push({
          todo: todo._id,
          actor: userId,
          targetUser: null,

          type: "TITLE_UPDATED",

          message: "Task title was updated.",

          metadata: {
            oldValue: todo.title,
            newValue: title,
          },
        });

        todo.title = title;
      }

      // ==========================================
      // DESCRIPTION
      //
      // Personal:
      // Owner
      //
      // Collaborative:
      // Owner + Editor
      // ==========================================

      if (description !== undefined && description !== todo.description) {
        if (isCollaborative && userRole !== "owner" && userRole !== "editor") {
          throw new Error(
            "You do not have permission to update the description"
          );
        }

        activities.push({
          todo: todo._id,
          actor: userId,
          targetUser: null,

          type: "DESCRIPTION_UPDATED",

          message: "Task description was updated.",

          metadata: {
            oldValue: todo.description,
            newValue: description,
          },
        });

        todo.description = description;
      }

      // ==========================================
      // PRIORITY
      // ==========================================

      if (priority !== undefined && priority !== todo.priority) {
        if (isCollaborative && userRole !== "owner" && userRole !== "editor") {
          throw new Error("You do not have permission to update priority");
        }

        activities.push({
          todo: todo._id,
          actor: userId,
          targetUser: null,

          type: "PRIORITY_UPDATED",

          message: "Task priority was updated.",

          metadata: {
            oldValue: todo.priority,
            newValue: priority,
          },
        });

        todo.priority = priority;
      }

      // ==========================================
      // ESTIMATED HOURS
      // ==========================================

      if (
        estimatedHours !== undefined &&
        estimatedHours !== todo.estimatedHours
      ) {
        if (isCollaborative && userRole !== "owner" && userRole !== "editor") {
          throw new Error(
            "You do not have permission to update estimated hours"
          );
        }

        activities.push({
          todo: todo._id,
          actor: userId,
          targetUser: null,

          type: "TASK_UPDATED",

          message: "Estimated hours were updated.",

          metadata: {
            oldValue: todo.estimatedHours,
            newValue: estimatedHours,
          },
        });

        todo.estimatedHours = estimatedHours;
      }

      // ==========================================
      // DEADLINE
      // ==========================================

      if (
        deadline !== undefined &&
        String(deadline) !== String(todo.deadline)
      ) {
        if (isCollaborative && userRole !== "owner" && userRole !== "editor") {
          throw new Error("You do not have permission to update the deadline");
        }

        activities.push({
          todo: todo._id,
          actor: userId,
          targetUser: null,

          type: "DEADLINE_UPDATED",

          message: "Task deadline was updated.",

          metadata: {
            oldValue: todo.deadline,
            newValue: deadline,
          },
        });

        todo.deadline = deadline;
      }

      // ==========================================
      // TAGS
      // ==========================================

      if (
        tags !== undefined &&
        JSON.stringify(tags) !== JSON.stringify(todo.tags)
      ) {
        if (isCollaborative && userRole !== "owner" && userRole !== "editor") {
          throw new Error("You do not have permission to update tags");
        }

        activities.push({
          todo: todo._id,
          actor: userId,
          targetUser: null,

          type: "TASK_UPDATED",

          message: "Task tags were updated.",

          metadata: {
            oldValue: todo.tags,
            newValue: tags,
          },
        });

        todo.tags = tags;
      }

      // ==========================================
      // STATUS
      //
      // Personal:
      // Owner
      //
      // Collaborative:
      // Owner + Editor + Contributor
      // ==========================================

      if (status !== undefined && status !== todo.status) {
        if (
          isCollaborative &&
          userRole !== "owner" &&
          userRole !== "editor" &&
          userRole !== "contributor"
        ) {
          throw new Error("You do not have permission to update task status");
        }

        activities.push({
          todo: todo._id,
          actor: userId,
          targetUser: null,

          type: "STATUS_UPDATED",

          message: "Task status was updated.",

          metadata: {
            oldValue: todo.status,
            newValue: status,
          },
        });

        todo.status = status;
      }

      // ==========================================
      // STEP 9: Check Whether Anything Changed
      // ==========================================

      if (activities.length === 0) {
        return;
      }

      // ==========================================
      // STEP 10: Save Updated Task
      // ==========================================

      await todo.save({ session });

      // ==========================================
      // STEP 11: Create Activities
      //
      // IMPORTANT:
      // Both personal and collaborative tasks
      // create activities.
      // ==========================================

      createdActivities = await TaskActivity.insertMany(activities, {
        session,
      });

      // ==========================================
      // STEP 12: Notifications
      //
      // IMPORTANT:
      // Notifications are ONLY created for
      // collaborative tasks.
      // ==========================================

      if (isCollaborative) {
        // ========================================
        // Get All Participants Except Actor
        // ========================================

        const participantIds = todo.participants
          .map((participant) => participant.user)
          .filter(
            (participantId) => participantId.toString() !== userId.toString()
          );

        // ========================================
        // Include Owner
        //
        // If owner is not inside participants,
        // add the owner manually.
        // ========================================

        if (
          todo.createdBy.toString() !== userId.toString() &&
          !participantIds.some(
            (participantId) =>
              participantId.toString() === todo.createdBy.toString()
          )
        ) {
          participantIds.push(todo.createdBy);
        }

        // ========================================
        // Remove Duplicate Users
        // ========================================

        const uniqueParticipantIds = [
          ...new Map(
            participantIds.map((participantId) => [
              participantId.toString(),
              participantId,
            ])
          ).values(),
        ];

        // ========================================
        // Create Notifications
        // ========================================

        if (uniqueParticipantIds.length > 0) {
          notifications = await Notification.insertMany(
            uniqueParticipantIds.map((participantId) => ({
              // Notification receiver
              user: participantId,

              // User who performed update
              sender: userId,

              type: "TASK_UPDATED",

              title: "Task Updated",

              message: `A task you are participating in was updated.`,

              todo: todo._id,

              isRead: false,
            })),
            { session }
          );
        }
      }
    });

    // ==========================================
    // STEP 13: No Changes Made
    // ==========================================

    if (createdActivities.length === 0) {
      return res
        .status(200)
        .json(
          new ApiResponse(200, todo, "No changes were made to the task.", true)
        );
    }

    // ==========================================
    // STEP 14: CACHE INVALIDATION
    // ==========================================

    const taskId = todo._id.toString();

    // Invalidate personal task-related caches
    await invalidateCacheSafely({
      keys: [soloTaskKey(taskId), soloProgressKey(taskId)],

      event: "SOLO_TASK_UPDATED",

      entityType: "SOLO_TASK",

      entityId: todo._id,

      actorId: userId,
    });

    // ==========================================
    // STEP 14: Emit Notifications
    //
    // Only collaborative tasks have notifications.
    // ==========================================

    for (const notification of notifications) {
      io.to(`user:${notification.user.toString()}`).emit(
        "notification",
        notification
      );
    }

    // ==========================================
    // STEP 15: Emit Activities
    //
    // Only collaborative tasks have a task room.
    // ==========================================

    if (Array.isArray(todo.participants) && todo.participants.length > 0) {
      for (const activity of createdActivities) {
        io.to(`task:${todo._id.toString()}`).emit("task:activity", activity);
      }
    }

    // ==========================================
    // STEP 16: Success Response
    // ==========================================

    return res
      .status(200)
      .json(new ApiResponse(200, todo, "Task updated successfully.", true));
  } catch (error) {
    console.error("updateTask Error:", error);

    // ==========================================
    // STEP 17: Handle Not Found
    // ==========================================

    if (error.message === "Task not found") {
      return res
        .status(404)
        .json(new ApiResponse(404, null, error.message, false));
    }

    // ==========================================
    // STEP 18: Handle Authorization
    // ==========================================

    if (error.message === "You are not a participant of this task") {
      return res
        .status(403)
        .json(new ApiResponse(403, null, error.message, false));
    }

    // ==========================================
    // STEP 19: Handle Permission Errors
    // ==========================================

    if (error.message.includes("permission")) {
      return res
        .status(403)
        .json(new ApiResponse(403, null, error.message, false));
    }

    // ==========================================
    // STEP 20: Handle Other Errors
    // ==========================================

    return res
      .status(500)
      .json(
        new ApiResponse(
          500,
          null,
          error.message || "Failed to update task",
          false
        )
      );
  } finally {
    // ==========================================
    // Always Close MongoDB Session
    // ==========================================

    await session.endSession();
  }
};
export const updateTaskStatus = async (req, res) => {
  const session = await mongoose.startSession();

  try {
    const { id } = req.params;
    const { status } = req.body;
    const userId = req.user.userId;

    // ==========================================
    // STEP 1: Validate MongoDB Task ID
    // ==========================================

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res
        .status(400)
        .json(new ApiResponse(400, null, "Invalid task ID", false));
    }

    // ==========================================
    // STEP 2: Validate Status
    // ==========================================

    const allowedStatuses = [
      "START",
      "PENDING",
      "ON_GOING",
      "COMPLETED",
      "IN_COMPLETE",
    ];

    if (!status) {
      return res
        .status(400)
        .json(new ApiResponse(400, null, "Status is required", false));
    }

    if (!allowedStatuses.includes(status)) {
      return res
        .status(400)
        .json(new ApiResponse(400, null, "Invalid status", false));
    }

    let todo;
    let createdActivities = [];
    let notifications = [];

    // ==========================================
    // STEP 3: Start MongoDB Transaction
    // ==========================================

    await session.withTransaction(async () => {
      // ==========================================
      // STEP 4: Find Task
      // ==========================================

      todo = await SingleTodo.findOne({
        _id: id,
        isDeleted: false,
        isArchived: false,
      }).session(session);

      if (!todo) {
        throw new Error("Task not found");
      }

      // ==========================================
      // STEP 5: Check Whether Task Is
      // Single or Collaborative
      // ==========================================

      const isCollaborative =
        Array.isArray(todo.participants) && todo.participants.length > 0;

      // ==========================================
      // STEP 6: Authorization
      // ==========================================

      let userRole = null;

      // Single task / Owner
      if (todo.createdBy.toString() === userId.toString()) {
        userRole = "owner";
      }

      // Collaborative task
      if (isCollaborative) {
        const participant = todo.participants.find(
          (participant) => participant.user.toString() === userId.toString()
        );

        if (participant) {
          userRole = participant.role;
        }
      }

      // ==========================================
      // User is neither owner nor participant
      // ==========================================

      if (!userRole) {
        throw new Error("You are not a participant of this task");
      }

      // ==========================================
      // Viewer cannot update status
      // ==========================================

      if (userRole === "viewer") {
        throw new Error("You do not have permission to update task status");
      }

      // ==========================================
      // STEP 7: Check Status Change
      // ==========================================

      if (status === todo.status) {
        return;
      }

      const oldStatus = todo.status;

      // ==========================================
      // STEP 8: Update Status
      // ==========================================

      todo.status = status;

      await todo.save({ session });

      // ==========================================
      // STEP 9:
      // Activity + Notification ONLY for
      // Collaborative Tasks
      // ==========================================

      if (isCollaborative) {
        // ========================================
        // Create Activity
        // ========================================

        const activity = {
          todo: todo._id,
          actor: userId,
          targetUser: null,

          type: "STATUS_UPDATED",

          message: "Task status was updated.",

          metadata: {
            oldValue: oldStatus,
            newValue: status,
          },
        };

        createdActivities = await TaskActivity.insertMany([activity], {
          session,
        });

        // ========================================
        // Get Participants
        // Except Current User
        // ========================================

        const participantIds = todo.participants
          .map((participant) => participant.user)
          .filter(
            (participantId) => participantId.toString() !== userId.toString()
          );

        // ========================================
        // Include Owner
        // If Owner Is Not In Participants
        // ========================================

        if (
          todo.createdBy.toString() !== userId.toString() &&
          !participantIds.some(
            (participantId) =>
              participantId.toString() === todo.createdBy.toString()
          )
        ) {
          participantIds.push(todo.createdBy);
        }

        // ========================================
        // Create Notifications
        // ========================================

        if (participantIds.length > 0) {
          notifications = await Notification.insertMany(
            participantIds.map((participantId) => ({
              // Receiver
              user: participantId,

              // Person who changed status
              sender: userId,

              type: "TASK_UPDATED",

              title: "Task Status Updated",

              message: `Task "${todo.title}" status was changed from ${oldStatus} to ${status}.`,

              todo: todo._id,

              isRead: false,
            })),
            { session }
          );
        }
      }
    });

    // ==========================================
    // STEP 10: No Status Change
    // ==========================================

    if (todo.status === status) {
      // If it was already the same status and
      // no activity was created
      if (createdActivities.length === 0) {
        return res
          .status(200)
          .json(
            new ApiResponse(
              200,
              todo,
              "Task status is already up to date.",
              true
            )
          );
      }
    }

    // ==========================================
    // STEP 11: CACHE INVALIDATION
    // ==========================================

    const taskId = todo._id.toString();

    const isCollaborative =
      Array.isArray(todo.participants) && todo.participants.length > 0;

    if (isCollaborative) {
      // ========================================
      // COLLABORATIVE TASK CACHE INVALIDATION
      // ========================================

      await invalidateCacheSafely({
        keys: [groupTaskKey(taskId), groupProgressKey(taskId)],

        event: "GROUP_TASK_STATUS_UPDATED",

        entityType: "GROUP_TASK",

        entityId: todo._id,

        actorId: userId,
      });
    } else {
      // ========================================
      // PERSONAL TASK CACHE INVALIDATION
      // ========================================

      await invalidateCacheSafely({
        keys: [soloTaskKey(taskId), soloProgressKey(taskId)],

        event: "SOLO_TASK_STATUS_UPDATED",

        entityType: "SOLO_TASK",

        entityId: todo._id,

        actorId: userId,
      });
    }

    // ==========================================
    // STEP 11: Emit Notifications
    // ONLY Collaborative Task
    // ==========================================

    for (const notification of notifications) {
      io.to(`user:${notification.user.toString()}`).emit(
        "notification",
        notification
      );
    }

    // ==========================================
    // STEP 12: Emit Activity
    // ONLY Collaborative Task
    // ==========================================

    for (const activity of createdActivities) {
      io.to(`task:${todo._id.toString()}`).emit("task:activity", activity);
    }

    // ==========================================
    // STEP 13: Success Response
    // ==========================================

    return res
      .status(200)
      .json(
        new ApiResponse(200, todo, "Task status updated successfully.", true)
      );
  } catch (error) {
    console.error("updateTaskStatus Error:", error);

    // ==========================================
    // Handle Not Found / Authorization
    // ==========================================

    if (
      error.message === "Task not found" ||
      error.message === "You are not a participant of this task"
    ) {
      return res
        .status(404)
        .json(new ApiResponse(404, null, error.message, false));
    }

    // ==========================================
    // Handle Permission Errors
    // ==========================================

    if (error.message.includes("permission")) {
      return res
        .status(403)
        .json(new ApiResponse(403, null, error.message, false));
    }

    // ==========================================
    // Handle Other Errors
    // ==========================================

    return res
      .status(500)
      .json(
        new ApiResponse(
          500,
          null,
          error.message || "Failed to update task status",
          false
        )
      );
  } finally {
    // ==========================================
    // Always End Session
    // ==========================================

    await session.endSession();
  }
};
export const deleteTask = async (req, res) => {
  const session = await mongoose.startSession();

  try {
    const { id } = req.params;
    const userId = req.user.userId;

    // ==========================================
    // STEP 1: Validate MongoDB Task ID
    // ==========================================

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res
        .status(400)
        .json(new ApiResponse(400, null, "Invalid task ID", false));
    }

    let deletedTask;
    let createdActivity = null;
    let notifications = [];

    // ==========================================
    // STEP 2: Start Transaction
    // ==========================================

    await session.withTransaction(async () => {
      // ==========================================
      // STEP 3: Find Task
      // ==========================================

      const todo = await SingleTodo.findOne({
        _id: id,
        isArchived: false,
        isDeleted: false,
      }).session(session);

      if (!todo) {
        throw new Error("Task not found");
      }

      // ==========================================
      // STEP 4: Determine Task Type
      // ==========================================

      const isCollaborative =
        Array.isArray(todo.participants) && todo.participants.length > 0;

      // ==========================================
      // STEP 5: Find Participant
      // ==========================================

      const participant = isCollaborative
        ? todo.participants.find(
            (participant) => participant.user.toString() === userId.toString()
          )
        : null;

      // ==========================================
      // STEP 6: Determine User Role
      // ==========================================

      let userRole = null;

      // Owner
      if (todo.createdBy.toString() === userId.toString()) {
        userRole = "owner";
      }

      // Collaborative participant
      else if (participant) {
        userRole = participant.role;
      }

      // ==========================================
      // STEP 7: Authorization
      // ==========================================

      if (!userRole) {
        throw new Error("You are not a participant of this task");
      }

      // ==========================================
      // PERSONAL TASK
      //
      // Only owner can delete.
      // ==========================================

      if (!isCollaborative && userRole !== "owner") {
        throw new Error("You do not have permission to delete this task");
      }

      // ==========================================
      // COLLABORATIVE TASK
      //
      // Only owner can delete the task.
      //
      // If you want editor to delete too,
      // change this condition.
      // ==========================================

      if (isCollaborative && userRole !== "owner") {
        throw new Error("Only the task owner can delete this task");
      }

      // ==========================================
      // STEP 8: Create Delete Activity
      //
      // Activity is created for BOTH:
      // Personal + Collaborative tasks.
      // ==========================================

      const activity = {
        todo: todo._id,
        actor: userId,
        targetUser: null,

        type: "TASK_DELETED",

        message: "Task was deleted.",

        metadata: {
          oldStatus: todo.status,
          taskTitle: todo.title,
        },
      };

      const activities = await TaskActivity.insertMany([activity], { session });

      createdActivity = activities[0];

      // ==========================================
      // STEP 9: Soft Delete Task
      // ==========================================

      todo.isDeleted = true;
      todo.deletedAt = new Date();

      await todo.save({ session });

      deletedTask = todo;

      // ==========================================
      // STEP 10: Notifications
      //
      // ONLY collaborative tasks.
      // Personal tasks have nobody to notify.
      // ==========================================

      if (isCollaborative) {
        // ========================================
        // Get all participants except actor
        // ========================================

        const participantIds = todo.participants
          .map((participant) => participant.user)
          .filter(
            (participantId) => participantId.toString() !== userId.toString()
          );

        // ========================================
        // Include owner if owner is not already
        // inside participants.
        // ========================================

        if (
          todo.createdBy.toString() !== userId.toString() &&
          !participantIds.some(
            (participantId) =>
              participantId.toString() === todo.createdBy.toString()
          )
        ) {
          participantIds.push(todo.createdBy);
        }

        // ========================================
        // Remove duplicate users
        // ========================================

        const uniqueParticipantIds = [
          ...new Map(
            participantIds.map((participantId) => [
              participantId.toString(),
              participantId,
            ])
          ).values(),
        ];

        // ========================================
        // Create Notifications
        // ========================================

        if (uniqueParticipantIds.length > 0) {
          notifications = await Notification.insertMany(
            uniqueParticipantIds.map((participantId) => ({
              // Notification receiver
              user: participantId,

              // User who deleted the task
              sender: userId,

              type: "TASK_DELETED",

              title: "Task Deleted",

              message: `The task "${todo.title}" was deleted.`,

              todo: todo._id,

              isRead: false,
            })),
            { session }
          );
        }
      }
    });

    // ==========================================
    // STEP 11: CACHE INVALIDATION
    // ==========================================

    const taskId = deletedTask._id.toString();

    const isCollaborative =
      Array.isArray(deletedTask.participants) &&
      deletedTask.participants.length > 0;

    if (isCollaborative) {
      // ========================================
      // COLLABORATIVE TASK CACHE INVALIDATION
      // ========================================

      await invalidateCacheSafely({
        keys: [
          groupTaskKey(taskId),
          groupProgressKey(taskId),
          // groupHistoryKey(taskId), if cached
        ],

        event: "GROUP_TASK_DELETED",

        entityType: "GROUP_TASK",

        entityId: deletedTask._id,

        actorId: userId,
      });
    } else {
      // ========================================
      // PERSONAL TASK CACHE INVALIDATION
      // ========================================

      await invalidateCacheSafely({
        keys: [soloTaskKey(taskId), soloProgressKey(taskId)],

        event: "SOLO_TASK_DELETED",

        entityType: "SOLO_TASK",

        entityId: deletedTask._id,

        actorId: userId,
      });
    }

    // ==========================================
    // STEP 11: Emit Notifications
    //
    // Only collaborative tasks have notifications.
    // ==========================================

    for (const notification of notifications) {
      io.to(`user:${notification.user.toString()}`).emit(
        "notification",
        notification
      );
    }

    // ==========================================
    // STEP 12: Emit Activity
    //
    // Only collaborative tasks have a task room.
    // ==========================================

    if (
      Array.isArray(deletedTask.participants) &&
      deletedTask.participants.length > 0
    ) {
      io.to(`task:${deletedTask._id.toString()}`).emit(
        "task:activity",
        createdActivity
      );

      // ========================================
      // Optional: Tell task room that task
      // has been deleted.
      // ========================================

      io.to(`task:${deletedTask._id.toString()}`).emit("task:deleted", {
        todoId: deletedTask._id,
        deletedBy: userId,
      });
    }

    // ==========================================
    // STEP 13: Success Response
    // ==========================================

    return res
      .status(200)
      .json(
        new ApiResponse(200, deletedTask, "Task deleted successfully", true)
      );
  } catch (error) {
    console.error("deleteTask Error:", error);

    // ==========================================
    // STEP 14: Handle Not Found
    // ==========================================

    if (error.message === "Task not found") {
      return res
        .status(404)
        .json(new ApiResponse(404, null, error.message, false));
    }

    // ==========================================
    // STEP 15: Handle Authorization
    // ==========================================

    if (error.message === "You are not a participant of this task") {
      return res
        .status(403)
        .json(new ApiResponse(403, null, error.message, false));
    }

    // ==========================================
    // STEP 16: Handle Permission
    // ==========================================

    if (error.message.includes("permission")) {
      return res
        .status(403)
        .json(new ApiResponse(403, null, error.message, false));
    }

    if (error.message.includes("Only the task owner")) {
      return res
        .status(403)
        .json(new ApiResponse(403, null, error.message, false));
    }

    // ==========================================
    // STEP 17: Handle Other Errors
    // ==========================================

    return res
      .status(500)
      .json(
        new ApiResponse(
          500,
          null,
          error.message || "Failed to delete task",
          false
        )
      );
  } finally {
    // ==========================================
    // Always Close Session
    // ==========================================

    await session.endSession();
  }
};
export const getTask = async (req, res) => {
  try {
    const { id } = req.params;

    // STEP 1: Validate ObjectId
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res
        .status(400)
        .json(new ApiResponse(400, null, "Invalid task ID", false));
    }

    //setup redis cahing for this controller
    const solo_redis_task = await getCache(soloTaskKey(id));
    if (solo_redis_task) {
      return new ApiResponse(
        200,
        { data: solo_redis_task },
        "Data retreived successfully",
        true
      );
    }

    //STEP:2 FIND TASK BY ID
    const task = await SingleTodo.findOne({
      _id: id,
      createdBy: req.user.userId,
      isArchived: false, // Ensure the task is not archived
      isDeleted: false,
    });

    //STEP:3 CHECK THE TASK IS FOUND OR NOT
    if (!task) {
      return res
        .status(404)
        .json(new ApiResponse(404, null, "Task not found", false));
    }

    //set the data inside redis
    await setCache(soloTaskKey, task, 500);

    //STEP:5 RETURN SUCCESS MESSAGE TO THE USER
    return res
      .status(200)
      .json(new ApiResponse(200, task, "Task fetched successfully", true));
  } catch (error) {
    return res
      .status(500)
      .json(new ApiResponse(500, null, error.message, false));
  }
};
export const getAllTasks = async (req, res) => {
  try {
    //redis checks
    const solo_redis_tasks = await getCache(soloTasksKey());
    if (solo_redis_tasks) {
      return new ApiResponse(
        200,
        { data: solo_redis_tasks },
        "data retreived successfully",
        true
      );
    }
    // STEP 1: Get all tasks of logged-in user
    const tasks = await SingleTodo.find({
      createdBy: req.user.userId,
      isArchived: false, // Ensure only non-archived tasks are fetched
      isDeleted: false,
    }).sort({ createdAt: -1 });

    if (!tasks) {
      return new ApiResponse(404, null, "Data not found", false);
    }

    await setCache(soloTasksKey, tasks, 500);

    // STEP 2: Return success
    return res
      .status(200)
      .json(new ApiResponse(200, tasks, "Tasks fetched successfully", true));
  } catch (error) {
    return res
      .status(500)
      .json(new ApiResponse(500, null, error.message, false));
  }
};
export const restoreArchiveTask = async (req, res) => {
  const session = await mongoose.startSession();

  try {
    const { id } = req.params;
    const userId = req.user.userId;

    // ==========================================
    // STEP 1: Validate MongoDB Task ID
    // ==========================================

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res
        .status(400)
        .json(new ApiResponse(400, null, "Invalid task ID", false));
    }

    let restoredTask;
    let createdActivity = null;
    let notifications = [];

    // ==========================================
    // STEP 2: Start Transaction
    //
    // Task restoration, activity creation and
    // notifications must succeed together.
    // ==========================================

    await session.withTransaction(async () => {
      // ==========================================
      // STEP 3: Find Archived Task
      //
      // Do NOT filter by createdBy here because
      // collaborative editors may also restore
      // the task.
      // ==========================================

      const todo = await SingleTodo.findOne({
        _id: id,
        isArchived: true,
        isDeleted: false,
      }).session(session);

      if (!todo) {
        throw new Error("Task not found");
      }

      // ==========================================
      // STEP 4: Determine Task Type
      //
      // A task is considered collaborative when
      // it contains participants.
      // ==========================================

      const isCollaborative =
        Array.isArray(todo.participants) && todo.participants.length > 0;

      // ==========================================
      // STEP 5: Find Current User as Participant
      //
      // This is only required for collaborative
      // tasks.
      // ==========================================

      const participant = isCollaborative
        ? todo.participants.find(
            (participant) => participant.user.toString() === userId.toString()
          )
        : null;

      // ==========================================
      // STEP 6: Determine User Role
      // ==========================================

      let userRole = null;

      // ------------------------------------------
      // Task Owner
      // ------------------------------------------

      if (todo.createdBy.toString() === userId.toString()) {
        userRole = "owner";
      }

      // ------------------------------------------
      // Collaborative Participant
      // ------------------------------------------
      else if (participant) {
        userRole = participant.role;
      }

      // ==========================================
      // STEP 7: Authorization
      // ==========================================

      if (!userRole) {
        throw new Error("You are not a participant of this task");
      }

      // ==========================================
      // PERSONAL TASK
      //
      // Only the owner can restore a personal task.
      // ==========================================

      if (!isCollaborative && userRole !== "owner") {
        throw new Error("You do not have permission to restore this task");
      }

      // ==========================================
      // COLLABORATIVE TASK
      //
      // Owner and editor can restore the task.
      // Viewer/member cannot restore it.
      // ==========================================

      if (isCollaborative && userRole !== "owner" && userRole !== "editor") {
        throw new Error("You do not have permission to restore this task");
      }

      // ==========================================
      // STEP 8: Create Task Activity
      //
      // Activity is created for both personal
      // and collaborative tasks.
      // ==========================================

      const activity = {
        todo: todo._id,
        actor: userId,

        // No specific target for a restore activity.
        targetUser: null,

        type: "TASK_RESTORED",

        message: `Task "${todo.title}" was restored.`,

        metadata: {
          oldValue: true,
          newValue: false,
          taskTitle: todo.title,
        },
      };

      const activities = await TaskActivity.insertMany([activity], { session });

      createdActivity = activities[0];

      // ==========================================
      // STEP 9: Restore Task
      //
      // Convert archived task back to active state.
      // ==========================================

      todo.isArchived = false;

      await todo.save({ session });

      restoredTask = todo;

      // ==========================================
      // STEP 10: Create Notifications
      //
      // Personal tasks have nobody else to notify.
      //
      // Collaborative tasks notify every participant
      // except the user who performed the restore.
      // ==========================================

      if (isCollaborative) {
        // ----------------------------------------
        // Get all participants except actor
        // ----------------------------------------

        const participantIds = todo.participants
          .map((participant) => participant.user)
          .filter(
            (participantId) => participantId.toString() !== userId.toString()
          );

        // ----------------------------------------
        // Include owner if owner is not already
        // present inside participants.
        // ----------------------------------------

        if (
          todo.createdBy.toString() !== userId.toString() &&
          !participantIds.some(
            (participantId) =>
              participantId.toString() === todo.createdBy.toString()
          )
        ) {
          participantIds.push(todo.createdBy);
        }

        // ----------------------------------------
        // Remove duplicate users
        // ----------------------------------------

        const uniqueParticipantIds = [
          ...new Map(
            participantIds.map((participantId) => [
              participantId.toString(),
              participantId,
            ])
          ).values(),
        ];

        // ----------------------------------------
        // Create Notifications
        // ----------------------------------------

        if (uniqueParticipantIds.length > 0) {
          notifications = await Notification.insertMany(
            uniqueParticipantIds.map((participantId) => ({
              // Notification receiver
              user: participantId,

              // User who restored the task
              sender: userId,

              type: "TASK_RESTORED",

              title: "Task Restored",

              message: `The task "${todo.title}" was restored.`,

              todo: todo._id,

              isRead: false,
            })),
            { session }
          );
        }
      }
    });

    // ==========================================
    // STEP 11: Emit Notifications
    //
    // Socket events are emitted AFTER the
    // transaction successfully commits.
    //
    // This prevents users from receiving a
    // notification for a transaction that failed.
    // ==========================================

    for (const notification of notifications) {
      io.to(`user:${notification.user.toString()}`).emit(
        "notification",
        notification
      );
    }

    // ==========================================
    // STEP 12: Emit Task Activity
    //
    // Only collaborative tasks have a task room.
    // ==========================================

    if (
      Array.isArray(restoredTask.participants) &&
      restoredTask.participants.length > 0
    ) {
      // ----------------------------------------
      // Notify task room about new activity
      // ----------------------------------------

      io.to(`task:${restoredTask._id.toString()}`).emit(
        "task:activity",
        createdActivity
      );

      // ----------------------------------------
      // Notify task room that task was restored
      // ----------------------------------------

      io.to(`task:${restoredTask._id.toString()}`).emit("task:restored", {
        todoId: restoredTask._id,
        restoredBy: userId,
      });
    }

    // ==========================================
    // STEP 13: Return Success Response
    // ==========================================

    return res
      .status(200)
      .json(
        new ApiResponse(200, restoredTask, "Task restored successfully", true)
      );
  } catch (error) {
    console.error("restoreArchiveTask Error:", error);

    // ==========================================
    // STEP 14: Handle Task Not Found
    // ==========================================

    if (error.message === "Task not found") {
      return res
        .status(404)
        .json(new ApiResponse(404, null, error.message, false));
    }

    // ==========================================
    // STEP 15: Handle Participant Authorization
    // ==========================================

    if (error.message === "You are not a participant of this task") {
      return res
        .status(403)
        .json(new ApiResponse(403, null, error.message, false));
    }

    // ==========================================
    // STEP 16: Handle Permission Errors
    // ==========================================

    if (error.message.includes("permission")) {
      return res
        .status(403)
        .json(new ApiResponse(403, null, error.message, false));
    }

    // ==========================================
    // STEP 17: Handle Unexpected Errors
    // ==========================================

    return res
      .status(500)
      .json(
        new ApiResponse(
          500,
          null,
          error.message || "Failed to restore task",
          false
        )
      );
  } finally {
    // ==========================================
    // STEP 18: Always Close MongoDB Session
    // ==========================================

    await session.endSession();
  }
};
export const restoreDeletedTask = async (req, res) => {
  const session = await mongoose.startSession();

  try {
    const { id } = req.params;
    const userId = req.user.userId;

    // ==========================================
    // STEP 1: Validate MongoDB Task ID
    // ==========================================

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res
        .status(400)
        .json(new ApiResponse(400, null, "Invalid task ID", false));
    }

    let restoredTask;
    let createdActivity = null;
    let notifications = [];

    // ==========================================
    // STEP 2: Start MongoDB Transaction
    //
    // Task restoration, activity creation and
    // notifications should succeed together.
    // ==========================================

    await session.withTransaction(async () => {
      // ==========================================
      // STEP 3: Find Deleted Task
      //
      // Do not filter by createdBy here because
      // collaborative participants may also have
      // permission to restore the task.
      // ==========================================

      const todo = await SingleTodo.findOne({
        _id: id,
        isDeleted: true,
      }).session(session);

      // ==========================================
      // STEP 4: Check Task Exists
      // ==========================================

      if (!todo) {
        throw new Error("Task not found");
      }

      // ==========================================
      // STEP 5: Determine Task Type
      //
      // A task is collaborative when it contains
      // one or more participants.
      // ==========================================

      const isCollaborative =
        Array.isArray(todo.participants) && todo.participants.length > 0;

      // ==========================================
      // STEP 6: Find Current User as Participant
      //
      // This is required only for collaborative
      // tasks.
      // ==========================================

      const participant = isCollaborative
        ? todo.participants.find(
            (participant) => participant.user.toString() === userId.toString()
          )
        : null;

      // ==========================================
      // STEP 7: Determine User Role
      // ==========================================

      let userRole = null;

      // ------------------------------------------
      // Task Owner
      // ------------------------------------------

      if (todo.createdBy.toString() === userId.toString()) {
        userRole = "owner";
      }

      // ------------------------------------------
      // Collaborative Participant
      // ------------------------------------------
      else if (participant) {
        userRole = participant.role;
      }

      // ==========================================
      // STEP 8: Authorization
      // ==========================================

      if (!userRole) {
        throw new Error("You are not a participant of this task");
      }

      // ==========================================
      // PERSONAL TASK
      //
      // Only the owner can restore a personal task.
      // ==========================================

      if (!isCollaborative && userRole !== "owner") {
        throw new Error("You do not have permission to restore this task");
      }

      // ==========================================
      // COLLABORATIVE TASK
      //
      // Owner and editor can restore the task.
      // Viewer/member cannot restore it.
      // ==========================================

      if (isCollaborative && userRole !== "owner" && userRole !== "editor") {
        throw new Error("You do not have permission to restore this task");
      }

      // ==========================================
      // STEP 9: Create Task Activity
      //
      // Activity is created for both personal and
      // collaborative tasks.
      // ==========================================

      const activity = {
        todo: todo._id,
        actor: userId,

        // No specific target user for restore activity.
        targetUser: null,

        type: "TASK_RESTORED",

        message: `Task "${todo.title}" was restored.`,

        metadata: {
          oldValue: true,
          newValue: false,
          taskTitle: todo.title,
        },
      };

      const activities = await TaskActivity.insertMany([activity], { session });

      createdActivity = activities[0];

      // ==========================================
      // STEP 10: Restore Deleted Task
      //
      // Reset soft-delete fields so the task becomes
      // active again.
      // ==========================================

      todo.isDeleted = false;
      todo.deletedAt = null;

      await todo.save({ session });

      restoredTask = todo;

      // ==========================================
      // STEP 11: Create Notifications
      //
      // Personal tasks do not have other users to
      // notify.
      //
      // Collaborative tasks notify all participants
      // except the user who restored the task.
      // ==========================================

      if (isCollaborative) {
        // ----------------------------------------
        // Get all participants except the actor
        // ----------------------------------------

        const participantIds = todo.participants
          .map((participant) => participant.user)
          .filter(
            (participantId) => participantId.toString() !== userId.toString()
          );

        // ----------------------------------------
        // Include owner if owner is not already
        // present inside participants.
        // ----------------------------------------

        if (
          todo.createdBy.toString() !== userId.toString() &&
          !participantIds.some(
            (participantId) =>
              participantId.toString() === todo.createdBy.toString()
          )
        ) {
          participantIds.push(todo.createdBy);
        }

        // ----------------------------------------
        // Remove duplicate users
        // ----------------------------------------

        const uniqueParticipantIds = [
          ...new Map(
            participantIds.map((participantId) => [
              participantId.toString(),
              participantId,
            ])
          ).values(),
        ];

        // ----------------------------------------
        // Create Notifications
        // ----------------------------------------

        if (uniqueParticipantIds.length > 0) {
          notifications = await Notification.insertMany(
            uniqueParticipantIds.map((participantId) => ({
              // Notification receiver
              user: participantId,

              // User who restored the task
              sender: userId,

              type: "TASK_RESTORED",

              title: "Task Restored",

              message: `The task "${todo.title}" was restored.`,

              todo: todo._id,

              isRead: false,
            })),
            { session }
          );
        }
      }
    });

    // ==========================================
    // STEP 12: Emit Notifications
    //
    // Socket events are emitted only after the
    // transaction successfully commits.
    // ==========================================

    for (const notification of notifications) {
      io.to(`user:${notification.user.toString()}`).emit(
        "notification",
        notification
      );
    }

    // ==========================================
    // STEP 13: Emit Task Activity
    //
    // Collaborative tasks have a dedicated
    // Socket.io task room.
    // ==========================================

    if (
      Array.isArray(restoredTask.participants) &&
      restoredTask.participants.length > 0
    ) {
      // ----------------------------------------
      // Notify task room about the activity
      // ----------------------------------------

      io.to(`task:${restoredTask._id.toString()}`).emit(
        "task:activity",
        createdActivity
      );

      // ----------------------------------------
      // Notify task room that task was restored
      // ----------------------------------------

      io.to(`task:${restoredTask._id.toString()}`).emit("task:restored", {
        todoId: restoredTask._id,
        restoredBy: userId,
      });
    }

    // ==========================================
    // STEP 14: Return Success Response
    // ==========================================

    return res
      .status(200)
      .json(
        new ApiResponse(200, restoredTask, "Task restored successfully", true)
      );
  } catch (error) {
    console.error("restoreDeletedTask Error:", error);

    // ==========================================
    // STEP 15: Handle Task Not Found
    // ==========================================

    if (error.message === "Task not found") {
      return res
        .status(404)
        .json(new ApiResponse(404, null, error.message, false));
    }

    // ==========================================
    // STEP 16: Handle Participant Authorization
    // ==========================================

    if (error.message === "You are not a participant of this task") {
      return res
        .status(403)
        .json(new ApiResponse(403, null, error.message, false));
    }

    // ==========================================
    // STEP 17: Handle Permission Errors
    // ==========================================

    if (error.message.includes("permission")) {
      return res
        .status(403)
        .json(new ApiResponse(403, null, error.message, false));
    }

    // ==========================================
    // STEP 18: Handle Unexpected Errors
    // ==========================================

    return res
      .status(500)
      .json(
        new ApiResponse(
          500,
          null,
          error.message || "Failed to restore task",
          false
        )
      );
  } finally {
    // ==========================================
    // STEP 19: Always Close MongoDB Session
    // ==========================================

    await session.endSession();
  }
};
export const archiveTask = async (req, res) => {
  const session = await mongoose.startSession();

  try {
    const { id } = req.params;
    const userId = req.user.userId;

    // STEP 1: Validate ObjectId
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res
        .status(400)
        .json(new ApiResponse(400, null, "Invalid task ID", false));
    }

    let task;

    await session.withTransaction(async () => {
      // STEP 2: Find task
      // Do NOT filter by createdBy here because
      // collaborative participants may also archive the task.
      task = await SingleTodo.findOne({
        _id: id,
        isArchived: false,
        isDeleted: false,
      }).session(session);

      // STEP 3: Check task exists
      if (!task) {
        const error = new Error("Task not found");
        error.statusCode = 404;
        throw error;
      }

      // STEP 4: Determine whether this is a collaborative task
      const isCollaborative = task.participants?.length > 0;

      let userRole = null;

      if (isCollaborative) {
        /*
         * Owner is stored in createdBy.
         */
        if (task.createdBy.toString() === userId) {
          userRole = "owner";
        } else {
          /*
           * Otherwise check participant role.
           */
          const participant = task.participants.find(
            (participant) => participant.user.toString() === userId
          );

          if (participant) {
            userRole = participant.role;
          }
        }

        // STEP 5: Permission check
        // Owner and editor can archive.
        if (userRole !== "owner" && userRole !== "editor") {
          const error = new Error(
            "You do not have permission to archive this task"
          );

          error.statusCode = 403;
          throw error;
        }
      } else {
        /*
         * Normal single task.
         *
         * Only the creator/owner can archive it.
         */
        if (task.createdBy.toString() !== userId) {
          const error = new Error(
            "You do not have permission to archive this task"
          );

          error.statusCode = 403;
          throw error;
        }

        userRole = "owner";
      }

      // STEP 6: Archive task
      task.isArchived = true;

      await task.save({ session });

      // STEP 7: Create activities and notifications
      if (isCollaborative) {
        /*
         * Notify every participant except the person
         * who performed the archive action.
         */
        const participantUserIds = task.participants
          .map((participant) => participant.user.toString())
          .filter((participantId) => participantId !== userId);

        const activities = participantUserIds.map((participantId) => ({
          todo: task._id,
          actor: userId,
          targetUser: participantId,
          type: "TASK_ARCHIVED",
          message: "Task was archived",
          metadata: {
            oldValue: false,
            newValue: true,
            role: userRole,
          },
        }));

        const notifications = participantUserIds.map((participantId) => ({
          user: participantId,
          sender: userId,
          type: "TASK_ARCHIVED",
          title: "Task Archived",
          message:
            userRole === "owner"
              ? "Task was archived by the owner"
              : "Task was archived by an editor",
          todo: task._id,
          isRead: false,
        }));

        // Only insert if there is something to insert
        if (activities.length > 0) {
          await TaskActivity.insertMany(activities, { session });
        }

        if (notifications.length > 0) {
          await Notification.insertMany(notifications, { session });
        }
      }
    });

    // STEP 8: Success response
    return res
      .status(200)
      .json(new ApiResponse(200, task, "Task archived successfully", true));
  } catch (error) {
    console.error("archiveTask error:", error);

    const statusCode = error.statusCode || 500;

    return res
      .status(statusCode)
      .json(
        new ApiResponse(
          statusCode,
          null,
          error.message || "Failed to archive task",
          false
        )
      );
  } finally {
    // STEP 9: Always close MongoDB session
    await session.endSession();
  }
};
export const shareTodo = async (req, res) => {
  const session = await mongoose.startSession();

  try {
    const { id } = req.params;
    const { email, role } = req.body;

    const userId = req.user.userId.toString();

    // ==========================================
    // STEP 1: Validate Task ID
    // ==========================================

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res
        .status(400)
        .json(new ApiResponse(400, null, "Invalid task ID", false));
    }

    // ==========================================
    // STEP 2: Validate Email
    // ==========================================

    if (!email || !email.trim()) {
      return res
        .status(400)
        .json(new ApiResponse(400, null, "Email is required", false));
    }

    // ==========================================
    // STEP 3: Validate Role
    // ==========================================

    const allowedRoles = ["viewer", "contributor", "editor"];

    if (!role || !allowedRoles.includes(role)) {
      return res
        .status(400)
        .json(new ApiResponse(400, null, "Invalid participant role", false));
    }

    const normalizedEmail = email.trim().toLowerCase();

    let task;
    let invitedUser;
    let invite;
    let notification;
    let activity;
    let message;

    // ==========================================
    // STEP 4: Transaction
    // ==========================================

    await session.withTransaction(async () => {
      // ==========================================
      // STEP 4.1: Find Task
      // ==========================================

      task = await SingleTodo.findOne({
        _id: id,
        createdBy: userId,
        isArchived: false,
        isDeleted: false,
      }).session(session);

      if (!task) {
        const error = new Error("Task not found");
        error.statusCode = 404;
        throw error;
      }

      // ==========================================
      // STEP 4.2: Find Invited User
      // ==========================================

      invitedUser = await User.findOne({
        email: normalizedEmail,
      })
        .select("_id name email profileImage")
        .session(session);

      if (!invitedUser) {
        const error = new Error("User not found");
        error.statusCode = 404;
        throw error;
      }

      // ==========================================
      // STEP 4.3: Prevent Self Invitation
      // ==========================================

      if (invitedUser._id.toString() === userId) {
        const error = new Error("You cannot invite yourself");

        error.statusCode = 400;
        throw error;
      }

      // ==========================================
      // STEP 4.4: Check Friendship
      // ==========================================

      const isFriend = await User.exists({
        _id: userId,
        friends: invitedUser._id,
      });

      if (!isFriend) {
        const error = new Error("User is not in your friend list");

        error.statusCode = 403;
        throw error;
      }

      // ==========================================
      // STEP 4.5: Check Existing Member
      // ==========================================

      const alreadyMember = task.participants.some(
        (participant) =>
          participant.user.toString() === invitedUser._id.toString()
      );

      if (alreadyMember) {
        const error = new Error("User is already a member of this task");

        error.statusCode = 409;
        throw error;
      }

      // ==========================================
      // STEP 4.6: Check Existing Pending Invitation
      // ==========================================

      const pendingInvite = await Invite.findOne({
        todo: task._id,
        invitedUser: invitedUser._id,
        status: "PENDING",
      }).session(session);

      if (pendingInvite) {
        const error = new Error("User already has a pending invitation");

        error.statusCode = 409;
        throw error;
      }

      // ==========================================
      // STEP 4.7: Create Invitation
      // ==========================================

      [invite] = await Invite.create(
        [
          {
            todo: task._id,
            invitedBy: userId,
            invitedUser: invitedUser._id,
            role,
            status: "PENDING",
          },
        ],
        { session }
      );

      // ==========================================
      // STEP 4.8: Create Notification
      // ==========================================

      [notification] = await Notification.create(
        [
          {
            user: invitedUser._id,
            sender: userId,
            type: "TASK_INVITE",
            title: "Task Invitation",
            message: `${req.user.name} invited you to join "${task.title}" as ${role}.`,
            todo: task._id,
            invite: invite._id,
            isRead: false,
          },
        ],
        { session }
      );

      // ==========================================
      // STEP 4.9: Create Task Activity
      // ==========================================

      [activity] = await TaskActivity.create(
        [
          {
            todo: task._id,
            actor: userId,
            targetUser: invitedUser._id,
            type: "MEMBER_INVITED",
            message: `${req.user.name} invited ${invitedUser.name} to join the task as ${role}.`,
            metadata: {
              extra: {
                role,
                invitedUserId: invitedUser._id,
                inviteId: invite._id,
              },
            },
          },
        ],
        { session }
      );

      // ==========================================
      // STEP 4.10: Create Chat Message
      // ==========================================

      [message] = await Message.create(
        [
          {
            sender: userId,
            type: "TASK_INVITE",
            invite: invite._id,
            todo: task._id,
            content: `${req.user.name} invited ${invitedUser.name} as ${role}.`,
          },
        ],
        { session }
      );
    });

    // ==========================================
    // STEP 5: Emit Notification
    // ==========================================

    req.io.to(`user:${invitedUser._id.toString()}`).emit("notification", {
      type: "TASK_INVITE",

      notification: {
        _id: notification._id,
        title: notification.title,
        message: notification.message,
        isRead: notification.isRead,
        createdAt: notification.createdAt,
      },

      sender: {
        _id: req.user.userId,
        name: req.user.name,
        profileImage: req.user.profileImage,
      },
    });

    // ==========================================
    // STEP 6: Emit New Invitation
    // ==========================================

    req.io.to(`user:${invitedUser._id.toString()}`).emit("invite:new", {
      invite: {
        _id: invite._id,
        role: invite.role,
        status: invite.status,
      },

      task: {
        _id: task._id,
        title: task.title,
      },

      sender: {
        _id: req.user.userId,
        name: req.user.name,
        profileImage: req.user.profileImage,
      },
    });

    // ==========================================
    // STEP 7: Emit Activity
    // ==========================================

    req.io.to(`task:${task._id.toString()}`).emit("task:activity", activity);

    // ==========================================
    // STEP 8: Emit Task Update
    // ==========================================

    req.io.to(`task:${task._id.toString()}`).emit("task:updated", {
      action: "MEMBER_INVITED",

      taskId: task._id,

      participant: {
        _id: invitedUser._id,
        name: invitedUser.name,
        email: invitedUser.email,
        role,
      },

      invitedBy: {
        _id: req.user.userId,
        name: req.user.name,
      },
    });

    // ==========================================
    // STEP 9: Emit Chat Message
    // ==========================================

    req.io.to(`task:${task._id.toString()}`).emit("message:new", {
      message: {
        _id: message._id,
        type: message.type,
        content: message.content,

        sender: {
          _id: req.user.userId,
          name: req.user.name,
          profileImage: req.user.profileImage,
        },

        createdAt: message.createdAt,
      },
    });

    // ==========================================
    // STEP 10: Response
    // ==========================================

    return res.status(201).json(
      new ApiResponse(
        201,
        {
          invite,
          notification,
          activity,
        },
        "Invitation sent successfully",
        true
      )
    );
  } catch (error) {
    console.error("Share Todo Error:", error);

    const statusCode = error.statusCode || 500;

    return res
      .status(statusCode)
      .json(
        new ApiResponse(
          statusCode,
          null,
          error.message || "Failed to share task",
          false
        )
      );
  } finally {
    await session.endSession();
  }
};
export const getTodoMembers = async (req, res) => {
  try {
    const { id } = req.params;

    // ==========================================
    // STEP 1: VALIDATE TODO ID
    // ==========================================

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res
        .status(400)
        .json(new ApiResponse(400, null, "Invalid todo ID", false));
    }

    // ==========================================
    // STEP 2: FIND TODO
    // ==========================================

    const task = await SingleTodo.findOne({
      _id: id,
      isArchived: false,
      isDeleted: false,
      $or: [
        // Task owner
        {
          createdBy: req.user.userId,
        },

        // Task participant
        {
          "participants.user": req.user.userId,
        },
      ],
    })
      .populate("participants.user", "name email profileImage bio")
      .populate("createdBy", "name email profileImage bio")
      .select("title createdBy participants");

    // ==========================================
    // STEP 3: CHECK TODO EXISTS
    // ==========================================

    if (!task) {
      return res
        .status(404)
        .json(new ApiResponse(404, null, "Todo not found", false));
    }

    // ==========================================
    // STEP 4: RETURN MEMBERS
    // ==========================================

    return res.status(200).json(
      new ApiResponse(
        200,
        {
          taskId: task._id,
          title: task.title,

          owner: task.createdBy,

          members: task.participants,
        },
        "Todo members fetched successfully",
        true
      )
    );
  } catch (error) {
    console.error("Get Todo Members Error:", error);

    return res
      .status(500)
      .json(new ApiResponse(500, null, "Failed to fetch todo members", false));
  }
};
export const updateTodoMemberRole = async (req, res) => {
  const session = await mongoose.startSession();

  try {
    const { id, memberId } = req.params;
    const { role } = req.body;

    // ==========================================
    // STEP 1: VALIDATE IDS
    // ==========================================

    if (
      !mongoose.Types.ObjectId.isValid(id) ||
      !mongoose.Types.ObjectId.isValid(memberId)
    ) {
      return res
        .status(400)
        .json(
          new ApiResponse(400, null, "Invalid task ID or member ID", false)
        );
    }

    // ==========================================
    // STEP 2: VALIDATE ROLE
    // ==========================================

    const allowedRoles = ["viewer", "contributor", "editor"];

    if (!allowedRoles.includes(role)) {
      return res
        .status(400)
        .json(
          new ApiResponse(
            400,
            null,
            "Invalid role. Allowed roles are viewer, contributor, and editor",
            false
          )
        );
    }

    const userId = req.user.userId;

    let updatedMember = null;
    let activity = null;
    let notification = null;

    // ==========================================
    // STEP 3: START TRANSACTION
    // ==========================================

    await session.withTransaction(async () => {
      // ==========================================
      // STEP 4: FIND TASK
      // ==========================================

      const task = await SingleTodo.findOne({
        _id: id,
        createdBy: userId,
        isArchived: false,
        isDeleted: false,
        "participants.user": memberId,
      }).session(session);

      // ==========================================
      // STEP 5: CHECK TASK
      // ==========================================

      if (!task) {
        throw new Error("TASK_NOT_FOUND");
      }

      // ==========================================
      // STEP 6: FIND MEMBER
      // ==========================================

      const member = task.participants.find(
        (participant) => participant.user.toString() === memberId
      );

      if (!member) {
        throw new Error("MEMBER_NOT_FOUND");
      }

      // ==========================================
      // STEP 7: PREVENT OWNER ROLE CHANGE
      // ==========================================

      if (member.role === "owner") {
        throw new Error("OWNER_ROLE_CANNOT_BE_CHANGED");
      }

      // ==========================================
      // STEP 8: CHECK SAME ROLE
      // ==========================================

      if (member.role === role) {
        throw new Error("SAME_ROLE");
      }

      // ==========================================
      // STEP 9: STORE OLD ROLE
      // ==========================================

      const oldRole = member.role;

      // ==========================================
      // STEP 10: UPDATE MEMBER ROLE
      // ==========================================

      member.role = role;

      await task.save({ session });

      // ==========================================
      // STEP 11: CREATE TASK ACTIVITY
      // ==========================================

      const createdActivity = await TaskActivity.create(
        [
          {
            todo: task._id,
            actor: userId,
            targetUser: memberId,
            type: "ROLE_CHANGED",
            message: `Owner changed member role from ${oldRole} to ${role}`,
            metadata: {
              oldValue: oldRole,
              newValue: role,
            },
          },
        ],
        { session }
      );

      activity = createdActivity[0];

      // ==========================================
      // STEP 12: CREATE NOTIFICATION
      // ==========================================

      const createdNotification = await Notification.create(
        [
          {
            user: memberId,
            sender: userId,
            type: "TASK_UPDATED",
            title: "Role Changed",
            message: `Your role was changed from ${oldRole} to ${role}`,
            todo: task._id,
          },
        ],
        { session }
      );

      notification = createdNotification[0];

      // ==========================================
      // STEP 13: PREPARE RESPONSE
      // ==========================================

      updatedMember = {
        user: member.user,
        oldRole,
        newRole: role,
      };
    });

    // ==========================================
    // STEP 14: EMIT TASK ACTIVITY
    // ==========================================

    io.to(`task:${id}`).emit("activity", activity);

    // ==========================================
    // STEP 15: EMIT NOTIFICATION TO MEMBER
    // ==========================================

    io.to(`user:${memberId}`).emit("notification", notification);

    // ==========================================
    // STEP 16: RETURN SUCCESS RESPONSE
    // ==========================================

    return res.status(200).json(
      new ApiResponse(
        200,
        {
          member: updatedMember,
          activity,
          notification,
        },
        "Member role updated successfully",
        true
      )
    );
  } catch (error) {
    // ==========================================
    // KNOWN ERRORS
    // ==========================================

    if (error.message === "TASK_NOT_FOUND") {
      return res
        .status(404)
        .json(
          new ApiResponse(
            404,
            null,
            "Task not found or you do not have permission",
            false
          )
        );
    }

    if (error.message === "MEMBER_NOT_FOUND") {
      return res
        .status(404)
        .json(new ApiResponse(404, null, "Member not found", false));
    }

    if (error.message === "OWNER_ROLE_CANNOT_BE_CHANGED") {
      return res
        .status(403)
        .json(
          new ApiResponse(
            403,
            null,
            "The owner's role cannot be changed",
            false
          )
        );
    }

    if (error.message === "SAME_ROLE") {
      return res
        .status(400)
        .json(
          new ApiResponse(400, null, "Member already has this role", false)
        );
    }

    // ==========================================
    // UNEXPECTED ERROR
    // ==========================================

    console.error("Update Todo Member Role Error:", error);

    return res
      .status(500)
      .json(new ApiResponse(500, null, "Failed to update member role", false));
  } finally {
    // ==========================================
    // END SESSION
    // ==========================================

    await session.endSession();
  }
};
export const removeTaskMember = async (req, res) => {
  const session = await mongoose.startSession();

  try {
    const { id, memberId } = req.params;

    // ==========================================
    // STEP 1: Validate IDs
    // ==========================================

    if (
      !mongoose.Types.ObjectId.isValid(id) ||
      !mongoose.Types.ObjectId.isValid(memberId)
    ) {
      return res
        .status(400)
        .json(
          new ApiResponse(400, null, "Invalid task ID or member ID", false)
        );
    }

    const userId = req.user.userId.toString();

    // ==========================================
    // STEP 2: Find Task
    // Only task owner can remove members
    // ==========================================

    const task = await SingleTodo.findOne({
      _id: id,
      createdBy: req.user.userId,
      isDeleted: false,
      isArchived: false,
    });

    if (!task) {
      return res
        .status(404)
        .json(new ApiResponse(404, null, "Task not found", false));
    }

    // ==========================================
    // STEP 3: Find Member
    // ==========================================

    const member = task.participants.find(
      (participant) => participant.user.toString() === memberId.toString()
    );

    if (!member) {
      return res
        .status(404)
        .json(
          new ApiResponse(404, null, "User is not a member of this task", false)
        );
    }

    // ==========================================
    // STEP 4: Prevent Owner Removal
    // ==========================================
    // The task owner should never be removed from
    // their own task.
    // ==========================================

    if (member.role === "owner") {
      return res
        .status(400)
        .json(
          new ApiResponse(400, null, "The task owner cannot be removed.", false)
        );
    }

    // ==========================================
    // STEP 5: Prevent Self Removal
    // ==========================================
    // If the owner wants to leave the task, they
    // should use a separate leave-task workflow.
    // ==========================================

    if (memberId.toString() === userId) {
      return res
        .status(400)
        .json(
          new ApiResponse(
            400,
            null,
            "You cannot remove yourself. Use leave task instead.",
            false
          )
        );
    }

    // ==========================================
    // STEP 6: Get Member Information
    // ==========================================
    // Store the old role before removing the member.
    // This information can be useful in activity logs.
    // ==========================================

    const removedRole = member.role;

    let updatedTask;
    let activity;
    let notification;

    // ==========================================
    // STEP 7: Transaction
    // ==========================================

    await session.withTransaction(async () => {
      // ------------------------------------------
      // Remove Member
      // ------------------------------------------
      // $pull removes the participant whose user
      // ID matches the member being removed.
      // ------------------------------------------

      updatedTask = await SingleTodo.findOneAndUpdate(
        {
          _id: id,
          createdBy: req.user.userId,
          isDeleted: false,
          isArchived: false,
        },
        {
          $pull: {
            participants: {
              user: memberId,
            },
          },
        },
        {
          new: true,
          session,
        }
      );

      if (!updatedTask) {
        const error = new Error("Task could not be updated.");

        error.statusCode = 500;

        throw error;
      }

      // ------------------------------------------
      // Create Task Activity
      // ------------------------------------------
      // targetUser identifies the member who was
      // removed from the task.
      //
      // This activity becomes part of the task's
      // permanent activity/history timeline.
      // ------------------------------------------

      [activity] = await TaskActivity.create(
        [
          {
            todo: task._id,
            actor: req.user.userId,
            targetUser: memberId,
            type: "MEMBER_REMOVED",
            message: `${req.user.name} removed a member from the task.`,
            metadata: {
              oldValue: removedRole,
              extra: {
                removedUserId: memberId,
                removedRole,
              },
            },
          },
        ],
        {
          session,
        }
      );

      // ------------------------------------------
      // Create Notification
      // ------------------------------------------
      // The removed member receives a personal
      // notification informing them that they were
      // removed from this task.
      // ------------------------------------------

      [notification] = await Notification.create(
        [
          {
            user: memberId,
            sender: req.user.userId,
            type: "MEMBER_REMOVED",
            title: "Removed from task",
            message: `You have been removed from "${task.title}".`,
            todo: task._id,
            isRead: false,
          },
        ],
        {
          session,
        }
      );
    });

    // ==========================================
    // STEP 8: Notify Removed Member
    // ==========================================
    // The database transaction has already committed,
    // so it is now safe to emit the real-time event.
    // ==========================================

    req.io.to(`user:${memberId.toString()}`).emit("notification", notification);

    // ==========================================
    // STEP 9: Emit Activity
    // ==========================================
    // Everyone currently connected to this task room
    // receives the activity update in real time.
    // ==========================================

    req.io.to(`task:${task._id.toString()}`).emit("task:activity", activity);

    // ==========================================
    // STEP 10: Emit Member Removed Event
    // ==========================================
    // Frontend can use this event to immediately
    // remove the member from the task UI.
    // ==========================================

    req.io.to(`task:${task._id.toString()}`).emit("task:member-removed", {
      taskId: task._id,
      member: {
        userId: memberId,
        role: removedRole,
      },
      removedBy: {
        _id: req.user.userId,
        name: req.user.name,
      },
    });

    // ==========================================
    // STEP 11: Response
    // ==========================================

    return res
      .status(200)
      .json(
        new ApiResponse(200, updatedTask, "Member removed successfully.", true)
      );
  } catch (error) {
    console.error("Remove Task Member Error:", error);

    return res
      .status(error.statusCode || 500)
      .json(
        new ApiResponse(
          error.statusCode || 500,
          null,
          error.message || "Failed to remove task member.",
          false
        )
      );
  } finally {
    // ==========================================
    // Always close MongoDB session
    // ==========================================

    await session.endSession();
  }
};
export const leaveTaskGroup = async (req, res) => {
  const session = await mongoose.startSession();

  try {
    const { id } = req.params;
    const userId = req.user.userId;

    // ==========================================
    // STEP 1: Validate Task ID
    // ==========================================

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res
        .status(400)
        .json(new ApiResponse(400, null, "Invalid task ID", false));
    }

    let todo;
    let notifications = [];

    await session.withTransaction(async () => {
      // ==========================================
      // STEP 2: Find Task + Verify Membership
      // ==========================================

      todo = await SingleTodo.findOne({
        _id: id,
        isArchived: false,
        isDeleted: false,
        "participants.user": userId,
      }).session(session);

      if (!todo) {
        const error = new Error("Task not found or you are not a participant");

        error.statusCode = 404;
        throw error;
      }

      // ==========================================
      // STEP 3: Find Current Participant
      // ==========================================

      const currentParticipant = todo.participants.find(
        (participant) => participant.user.toString() === userId.toString()
      );

      if (!currentParticipant) {
        const error = new Error("You are not a participant of this task");

        error.statusCode = 403;
        throw error;
      }

      // ==========================================
      // STEP 4: Owner Cannot Leave
      // ==========================================

      if (currentParticipant.role === "owner") {
        const error = new Error("Task owner cannot leave the group");

        error.statusCode = 403;
        throw error;
      }

      // ==========================================
      // STEP 5: Get Remaining Participants
      // ==========================================

      const remainingParticipants = todo.participants
        .filter(
          (participant) => participant.user.toString() !== userId.toString()
        )
        .map((participant) => participant.user);

      // ==========================================
      // STEP 6: Remove Participant
      // ==========================================

      await SingleTodo.updateOne(
        {
          _id: id,
          "participants.user": userId,
        },
        {
          $pull: {
            participants: {
              user: userId,
            },
          },
        },
        {
          session,
        }
      );

      // ==========================================
      // STEP 7: Create Task Activity
      // ==========================================

      await TaskActivity.create(
        [
          {
            todo: todo._id,
            actor: userId,
            targetUser: userId,
            type: "MEMBER_LEFT",
            message: "A member left the task group",
          },
        ],
        {
          session,
        }
      );

      // ==========================================
      // STEP 8: Create Notifications
      // ==========================================

      if (remainingParticipants.length > 0) {
        const notificationData = remainingParticipants.map((participantId) => ({
          user: participantId,
          sender: userId,
          type: "MEMBER_LEFT",
          title: "Member left the task",
          message: `A member has left the task group "${todo.title}"`,
          todo: todo._id,
        }));

        notifications = await Notification.insertMany(notificationData, {
          session,
        });
      }
    });

    // ==========================================
    // STEP 9: Emit Task Activity
    // ==========================================

    io.to(`task:${id}`).emit("task:activity", {
      type: "MEMBER_LEFT",
      todo: id,
      actor: userId,
      targetUser: userId,
      message: "A member left the task group",
    });

    // ==========================================
    // STEP 10: Emit Notifications
    // ==========================================

    notifications.forEach((notification) => {
      io.to(`user:${notification.user.toString()}`).emit(
        "notification:leave",
        notification
      );
    });

    // ==========================================
    // STEP 11: Response
    // ==========================================

    return res.status(200).json(
      new ApiResponse(
        200,
        {
          taskId: todo._id,
          userId,
        },
        "You have successfully left the task group",
        true
      )
    );
  } catch (error) {
    console.error("leaveTaskGroup Error:", error);

    return res
      .status(error.statusCode || 500)
      .json(
        new ApiResponse(
          error.statusCode || 500,
          null,
          error.message || "Failed to leave task group",
          false
        )
      );
  } finally {
    await session.endSession();
  }
};
export const getAllPendingInvitations = async (req, res) => {
  try {
    const pendingInvitations = await Invite.find({
      invitedUser: req.user.userId,
      status: "PENDING",
    })
      .populate("todo", "title description priority deadline")
      .populate("inviter", "name email profileImage")
      .sort({ createdAt: -1 });

    return res
      .status(200)
      .json(
        new ApiResponse(
          200,
          { invitations: pendingInvitations },
          pendingInvitations.length
            ? "Pending invitations retrieved successfully"
            : "No pending invitations found",
          true
        )
      );
  } catch (error) {
    return res
      .status(500)
      .json(new ApiResponse(500, null, error.message, false));
  }
};

export const getTaskPendingInvitations = async (req, res) => {
  try {
    const { id } = req.params;

    // ==========================================
    // VALIDATE TASK ID
    // ==========================================

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res
        .status(400)
        .json(new ApiResponse(400, null, "Invalid task id", false));
    }

    // ==========================================
    // VERIFY TASK OWNERSHIP
    // ==========================================

    const todo = await SingleTodo.findOne({
      _id: id,
      createdBy: req.user.userId,
      isArchived: false,
      isDeleted: false,
    });

    if (!todo) {
      return res
        .status(404)
        .json(new ApiResponse(404, null, "Task not found", false));
    }

    // ==========================================
    // GET PENDING INVITATIONS
    // ==========================================

    const pendingInvitations = await Invite.find({
      todo: id,
      status: "PENDING",
    })
      .populate("invitedUser", "name email profileImage")
      .sort({ createdAt: -1 });

    return res
      .status(200)
      .json(
        new ApiResponse(
          200,
          { invitations: pendingInvitations },
          pendingInvitations.length
            ? "Pending invitations retrieved successfully"
            : "No pending invitations found",
          true
        )
      );
  } catch (error) {
    return res
      .status(500)
      .json(new ApiResponse(500, null, error.message, false));
  }
};
export const acceptInvitation = async (req, res) => {
  const session = await mongoose.startSession();

  try {
    const { inviteId } = req.params;
    const userId = req.user.userId;

    // =====================================================
    // STEP 1: VALIDATE INVITATION ID
    // =====================================================

    if (!mongoose.Types.ObjectId.isValid(inviteId)) {
      return res
        .status(400)
        .json(new ApiResponse(400, null, "Invalid invitation id", false));
    }

    let updatedTask;
    let acceptedInvite;
    let notifications = [];
    let activity;
    let user;

    // =====================================================
    // GET ACCEPTING USER
    // =====================================================

    user = await User.findById(userId).select("name");

    if (!user) {
      return res
        .status(404)
        .json(new ApiResponse(404, null, "User not found", false));
    }

    // =====================================================
    // TRANSACTION
    // =====================================================

    await session.withTransaction(async () => {
      // ===================================================
      // STEP 2: FIND INVITATION
      // ===================================================

      const invite = await Invite.findOne({
        _id: inviteId,
        invitedUser: userId,
        isInviteAccepted: false,
        status: "PENDING",
      }).session(session);

      // ===================================================
      // STEP 3: CHECK INVITATION
      // ===================================================

      if (!invite) {
        throw new ApiError(404, "Invitation not found or already processed");
      }

      // ===================================================
      // STEP 4: FIND TASK
      // ===================================================

      const task = await SingleTodo.findOne({
        _id: invite.todo,
        isDeleted: false,
        isArchived: false,
      }).session(session);

      if (!task) {
        throw new ApiError(404, "Task not found");
      }

      // ===================================================
      // STEP 5: OWNER CANNOT ACCEPT HIS OWN INVITATION
      // ===================================================

      if (task.createdBy.toString() === userId.toString()) {
        throw new ApiError(400, "Task owner cannot accept an invitation");
      }

      // ===================================================
      // STEP 6: CHECK USER ALREADY EXISTS
      // ===================================================

      const alreadyParticipant = task.participants.some(
        (participant) => participant.user.toString() === userId.toString()
      );

      if (alreadyParticipant) {
        throw new ApiError(409, "You are already a participant of this task");
      }

      // ===================================================
      // STEP 7: ADD USER TO PARTICIPANTS
      // ===================================================

      updatedTask = await SingleTodo.findOneAndUpdate(
        {
          _id: task._id,
          isDeleted: false,
          isArchived: false,

          // Important:
          // Prevent duplicate participant
          "participants.user": {
            $ne: userId,
          },
        },
        {
          $push: {
            participants: {
              user: userId,
              role: invite.role,
            },
          },
        },
        {
          new: true,
          session,
        }
      );

      if (!updatedTask) {
        throw new ApiError(409, "You are already a participant of this task");
      }

      // ===================================================
      // STEP 8: ACCEPT INVITATION
      // ===================================================

      invite.status = "ACCEPTED";
      invite.isInviteAccepted = true;

      await invite.save({ session });

      acceptedInvite = invite;

      // ===================================================
      // STEP 9: FIND ALL NOTIFICATION RECIPIENTS
      // ===================================================

      /*
        We want:

        OWNER        → Notification
        MEMBER 1     → Notification
        MEMBER 2     → Notification
        MEMBER 3     → Notification

        ACCEPTED USER → NO notification
      */

      const recipientIds = new Set();

      // Add owner
      recipientIds.add(task.createdBy.toString());

      // Add existing participants
      for (const participant of task.participants) {
        const participantId = participant.user.toString();

        if (participantId !== userId.toString()) {
          recipientIds.add(participantId);
        }
      }

      // ===================================================
      // STEP 10: CREATE NOTIFICATIONS
      // ===================================================

      notifications = Array.from(recipientIds).map((recipientId) => {
        const isOwner = recipientId === task.createdBy.toString();

        return {
          user: recipientId,
          sender: userId,

          type: isOwner ? "TASK_ACCEPTED" : "TASK_MEMBER_JOINED",

          title: isOwner ? "Invitation Accepted" : "New Member Joined",

          message: isOwner
            ? `${user.name} accepted your invitation.`
            : `${user.name} joined the task.`,

          todo: updatedTask._id,
          invite: acceptedInvite._id,
        };
      });

      if (notifications.length > 0) {
        await Notification.insertMany(notifications, {
          session,
        });
      }

      // ===================================================
      // STEP 11: CREATE TASK ACTIVITY
      // ===================================================

      const [createdActivity] = await TaskActivity.create(
        [
          {
            todo: updatedTask._id,

            // User who accepted invitation
            actor: userId,

            // User who joined the task
            targetUser: userId,

            type: "MEMBER_JOINED",

            message: `${user.name} joined the task.`,

            metadata: {
              extra: {
                role: acceptedInvite.role,
                invite: acceptedInvite._id,
              },
            },
          },
        ],
        {
          session,
        }
      );

      activity = createdActivity;
    });

    // =====================================================
    // TRANSACTION SUCCESSFULLY COMMITTED
    // NOW EMIT SOCKET EVENTS
    // =====================================================

    // Assuming:
    // const io = req.app.get("io");

    const io = req.app.get("io");

    if (io) {
      // ===================================================
      // STEP 12: EMIT NOTIFICATION TO OWNER + MEMBERS
      // ===================================================

      for (const notification of notifications) {
        io.to(`user:${notification.user.toString()}`).emit(
          "notification:new",
          notification
        );
      }

      // ===================================================
      // STEP 13: EMIT ACTIVITY TO TASK ROOM
      // ===================================================

      io.to(`task:${updatedTask._id.toString()}`).emit(
        "task:activity",
        activity
      );

      // ===================================================
      // STEP 14: EMIT MEMBER JOINED EVENT
      // ===================================================

      io.to(`task:${updatedTask._id.toString()}`).emit("task:member-joined", {
        todoId: updatedTask._id,
        userId,
        role: acceptedInvite.role,
      });
    }

    // =====================================================
    // STEP 15: SUCCESS RESPONSE
    // =====================================================

    return res
      .status(200)
      .json(
        new ApiResponse(
          200,
          updatedTask,
          "Invitation accepted successfully",
          true
        )
      );
  } catch (error) {
    console.error("Accept invitation error:", error);

    if (error instanceof ApiError) {
      return res
        .status(error.statusCode)
        .json(new ApiResponse(error.statusCode, null, error.message, false));
    }

    return res
      .status(500)
      .json(
        new ApiResponse(
          500,
          null,
          error.message || "Failed to accept invitation",
          false
        )
      );
  } finally {
    await session.endSession();
  }
};
export const declineInvitation = async (req, res) => {
  const session = await mongoose.startSession();

  try {
    const { inviteId } = req.params;
    const userId = req.user.userId;

    if (!mongoose.Types.ObjectId.isValid(inviteId)) {
      return res
        .status(400)
        .json(new ApiResponse(400, null, "Invalid invitation id", false));
    }

    let invitation;
    let task;
    let notification;
    let activity;

    await session.withTransaction(async () => {
      // STEP 1: Find invitation
      invitation = await Invite.findOne({
        _id: inviteId,
        invitedUser: userId,
        status: "PENDING",
      }).session(session);

      if (!invitation) {
        const error = new Error("Invitation not found or already processed");
        error.statusCode = 404;
        throw error;
      }

      // STEP 2: Find task
      task = await SingleTodo.findOne({
        _id: invitation.todo,
        createdBy: invitation.invitedBy,
        isArchived: false,
        isDeleted: false,
      }).session(session);

      if (!task) {
        const error = new Error("Task not found");
        error.statusCode = 404;
        throw error;
      }

      // STEP 3: Get inviter and invited user's names
      const [sender, actor] = await Promise.all([
        User.findById(invitation.invitedBy).select("name").session(session),

        User.findById(userId).select("name").session(session),
      ]);

      if (!sender) {
        const error = new Error("Invitation sender not found");
        error.statusCode = 404;
        throw error;
      }

      if (!actor) {
        const error = new Error("User not found");
        error.statusCode = 404;
        throw error;
      }

      // STEP 4: Reject invitation
      invitation.status = "REJECTED";
      invitation.isInviteAccepted = false;

      await invitation.save({ session });

      // STEP 5: Create notification
      notification = await Notification.create(
        [
          {
            user: invitation.invitedBy,
            sender: userId,
            type: "TASK_REJECTED",
            title: "Invitation rejected",
            message: `${actor.name} rejected your invitation to join "${task.title}"`,
            todo: task._id,
            invite: invitation._id,
          },
        ],
        { session }
      );

      notification = notification[0];

      // STEP 6: Create activity
      activity = await TaskActivity.create(
        [
          {
            todo: task._id,
            actor: userId,
            targetUser: invitation.invitedBy,
            type: "TASK_REJECTED",
            message: `${actor.name} rejected the invitation sent by ${sender.name}`,
            metadata: {
              oldValue: "PENDING",
              newValue: "REJECTED",
            },
          },
        ],
        { session }
      );

      activity = activity[0];
    });

    // Emit events only after transaction successfully commits
    io.to(`user:${invitation.invitedBy}`).emit(
      "notification:rejected",
      notification
    );

    io.to(`task:${task._id}`).emit("activity", activity);

    return res.status(200).json(
      new ApiResponse(
        200,
        {
          invitation,
          taskId: task._id,
        },
        "Invitation rejected successfully",
        true
      )
    );
  } catch (error) {
    console.error("Decline invitation error:", error);

    const statusCode = error.statusCode || 500;

    return res
      .status(statusCode)
      .json(new ApiResponse(statusCode, null, error.message, false));
  } finally {
    await session.endSession();
  }
};

export const cloneSingleTask = async (req, res) => {
  const session = await mongoose.startSession();

  try {
    const { id } = req.params;
    const userId = req.user.userId;

    // STEP 1: Validate task ID
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res
        .status(400)
        .json(new ApiResponse(400, null, "Invalid task id", false));
    }

    let task;
    let clonedTask;
    let notification = null;
    let activity = null;

    await session.withTransaction(async () => {
      // STEP 2: Find original task
      task = await SingleTodo.findOne({
        _id: id,
        isArchived: false,
        isDeleted: false,
      }).session(session);

      if (!task) {
        const error = new Error("Task not found");
        error.statusCode = 404;
        throw error;
      }

      // STEP 3: Check authorization
      let allowed = false;

      // Task owner
      if (task.createdBy.toString() === userId.toString()) {
        allowed = true;
      } else {
        // Check participant
        const participant = task.participants?.find(
          (p) => p.user.toString() === userId.toString()
        );

        if (
          participant &&
          ["owner", "editor", "contributor"].includes(participant.role)
        ) {
          allowed = true;
        }
      }

      if (!allowed) {
        const error = new Error(
          "You don't have permission to clone this task."
        );

        error.statusCode = 403;
        throw error;
      }

      // STEP 4: Get actor and target user names
      const [actor, targetUser] = await Promise.all([
        // Actor = user cloning the task
        User.findById(userId).select("name").session(session),

        // Target = original task owner
        User.findById(task.createdBy).select("name").session(session),
      ]);

      if (!actor) {
        const error = new Error("User not found");
        error.statusCode = 404;
        throw error;
      }

      if (!targetUser) {
        const error = new Error("Task owner not found");
        error.statusCode = 404;
        throw error;
      }

      // STEP 5: Create cloned task
      [clonedTask] = await SingleTodo.create(
        [
          {
            title: `${task.title} (Copy)`,
            description: task.description,
            source: task.source,
            priority: task.priority,
            estimatedHours: task.estimatedHours,
            deadline: task.deadline,
            tags: [...task.tags],

            // New owner
            createdBy: userId,

            // Don't copy participants
            participants: [],

            // Don't copy subtasks
            SubTodos: [],

            // Don't copy invitations
            taskInvitations: [],

            // Fresh task
            status: "START",
            isArchived: false,
            isDeleted: false,
            deletedAt: null,
          },
        ],
        { session }
      );

      // STEP 6: Add cloned task to user's account
      await User.findByIdAndUpdate(
        userId,
        {
          $push: {
            groupTasks: clonedTask._id,
          },
          $inc: {
            totalGroupTasks: 1,
          },
        },
        { session }
      );

      // STEP 7: Create notification and activity
      // Only notify original owner when another user clones the task
      if (task.createdBy.toString() !== userId.toString()) {
        // ---------------------------------------------------------
        // NOTIFICATION
        // ---------------------------------------------------------

        const notificationResult = await Notification.create(
          [
            {
              // Target user
              user: task.createdBy,

              // Actor
              sender: userId,

              type: "TASK_CLONED",

              title: "Task cloned",

              message: `${actor.name} cloned your task "${task.title}"`,

              // Your existing Notification schema uses "todo"
              todo: task._id,

              isRead: false,
            },
          ],
          { session }
        );

        notification = notificationResult[0];

        // ---------------------------------------------------------
        // ACTIVITY
        // ---------------------------------------------------------

        const activityResult = await TaskActivity.create(
          [
            {
              // Original task
              todo: task._id,

              // Actor = person who cloned
              actor: userId,

              // Target = original owner
              targetUser: task.createdBy,

              type: "TASK_CLONED",

              message: `${actor.name} cloned ${targetUser.name}'s task "${task.title}"`,

              metadata: {
                clonedTaskId: clonedTask._id,
              },
            },
          ],
          { session }
        );

        activity = activityResult[0];
      }
    });

    // =========================================================
    // STEP 8: Emit realtime events AFTER transaction commits
    // =========================================================

    if (notification) {
      io.to(`user:${notification.user}`).emit(
        "notification:cloned",
        notification
      );
    }

    if (activity) {
      io.to(`task:${task._id}`).emit("activity", activity);
    }

    // =========================================================
    // STEP 9: Return response
    // =========================================================

    return res.status(201).json(
      new ApiResponse(
        201,
        {
          task: clonedTask,
          notification,
          activity,
        },
        "Task cloned successfully",
        true
      )
    );
  } catch (error) {
    console.error("Clone single task error:", error);

    const statusCode = error.statusCode || 500;

    return res
      .status(statusCode)
      .json(
        new ApiResponse(
          statusCode,
          null,
          error.message || "Failed to clone task",
          false
        )
      );
  } finally {
    await session.endSession();
  }
};
export const commentTask = async (req, res) => {
  const session = await mongoose.startSession();

  try {
    const { id } = req.params;
    const { message } = req.body;
    const userId = req.user.userId.toString();

    // =========================================================
    // STEP 1: Validate task ID
    // =========================================================

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res
        .status(400)
        .json(new ApiResponse(400, null, "Invalid task id", false));
    }

    // =========================================================
    // STEP 2: Validate message
    // =========================================================

    if (!message || !message.trim()) {
      return res
        .status(400)
        .json(new ApiResponse(400, null, "Message is required", false));
    }

    let comment;

    await session.withTransaction(async () => {
      // =======================================================
      // STEP 3: Find task
      // =======================================================

      const task = await SingleTodo.findOne({
        _id: id,
        isArchived: false,
        isDeleted: false,
      }).session(session);

      if (!task) {
        const error = new Error("Task not found");
        error.statusCode = 404;
        throw error;
      }

      // =======================================================
      // STEP 4: Authorization
      // =======================================================

      const isOwner = task.createdBy.toString() === userId;

      const isParticipant = task.participants.some(
        (participant) => participant.user.toString() === userId
      );

      if (!isOwner && !isParticipant) {
        const error = new Error("You are not allowed to comment on this task");

        error.statusCode = 403;
        throw error;
      }

      // =======================================================
      // STEP 5: Create comment
      // =======================================================

      const newComment = new Comment({
        todo: task._id,
        user: userId,
        message: message.trim(),
      });

      await newComment.save({ session });

      comment = newComment;

      // =======================================================
      // STEP 6: Attach comment to task
      // =======================================================

      task.comments.push(comment._id);

      await task.save({ session });

      // =======================================================
      // STEP 7: Build recipients
      //
      // If OWNER comments:
      //     No notification
      //
      // If PARTICIPANT comments:
      //     Notify owner + other participants
      // =======================================================

      let uniqueRecipients = [];

      if (!isOwner) {
        const recipients = [
          task.createdBy.toString(),
          ...task.participants.map((participant) =>
            participant.user.toString()
          ),
        ];

        // Remove duplicates + remove commenter
        uniqueRecipients = [...new Set(recipients)].filter(
          (recipientId) => recipientId !== userId
        );
      }

      // =======================================================
      // STEP 8: Create notifications
      // =======================================================

      if (uniqueRecipients.length > 0) {
        const notifications = uniqueRecipients.map((recipientId) => ({
          user: recipientId,
          sender: userId,
          todo: task._id,
          type: "TASK_COMMENTED",
          title: "New Task Comment",
          message: `${req.user.name} commented on the task.`,
        }));

        await Notification.insertMany(notifications, {
          session,
        });
      }

      // =======================================================
      // STEP 9: Create task activities
      //
      // Activity is useful for the task history/audit timeline.
      // We create activity for every recipient.
      // =======================================================

      if (uniqueRecipients.length > 0) {
        const activities = uniqueRecipients.map((recipientId) => ({
          todo: task._id,
          actor: userId,
          targetUser: recipientId,
          type: "TASK_COMMENT",
          message: `${req.user.name} commented on the task.`,
        }));

        await TaskActivity.insertMany(activities, {
          session,
        });
      }

      // =======================================================
      // STEP 10: Populate comment author
      //
      // Populate inside transaction so returned comment is ready.
      // =======================================================

      await comment.populate({
        path: "user",
        select: "name email profileImage",
      });
    });

    // =========================================================
    // STEP 11: Emit Socket.io event AFTER transaction succeeds
    // =========================================================

    req.io.to(`task:${id}`).emit("task:comment-added", {
      taskId: id,
      comment,
    });

    // =========================================================
    // STEP 12: Success response
    // =========================================================

    return res
      .status(201)
      .json(new ApiResponse(201, comment, "Comment added successfully", true));
  } catch (error) {
    console.error("commentTask error:", error);

    const statusCode = error.statusCode || 500;

    return res
      .status(statusCode)
      .json(
        new ApiResponse(
          statusCode,
          null,
          error.statusCode ? error.message : "Internal Server Error",
          false
        )
      );
  } finally {
    await session.endSession();
  }
};
export const getCommentTasks = async (req, res) => {
  try {
    const { id } = req.params;
    const page = Math.max(parseInt(req.query.page) || 1, 1);
    const limit = Math.min(parseInt(req.query.limit) || 10, 50);
    const skip = (page - 1) * limit;

    // STEP 1: Validate Task ID
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res
        .status(400)
        .json(new ApiResponse(400, null, "Invalid task id", false));
    }

    const task = await SingleTodo.findOne({
      _id: id,
      isDeleted: false,
      isArchived: fase,
      $or: [
        { createdBy: req.user.userID },
        {
          participants: {
            $elemMatch: {
              user: req.user.userId,
            },
          },
        },
      ],
    }).populate({
      path: "comments",
      option: {
        sort: { createdAt: -1 },
        skip,
        limit,
      },
      populate: {
        path: "user",
        select: "name email profileImage",
      },
    });
    if (!task) {
      return res
        .status(404)
        .json(new ApiResponse(404, null, "Task not found", false));
    }

    // STEP 3: Pagination Metadata
    const totalComments = task.comments.length;
    // Better count using the stored ObjectId array
    const total = await Todo.findById(id).select("comments");

    // STEP 4: Success Response
    return res.status(200).json(
      new ApiResponse(
        200,
        {
          comments: task.comments,
          pagination: {
            page,
            limit,
            totalComments: totalCount,
            totalPages,
            hasNextPage: page < totalPages,
            hasPreviousPage: page > 1,
          },
        },
        "Comments fetched successfully",
        true
      )
    );
  } catch (error) {
    console.error(error);

    return res
      .status(500)
      .json(new ApiResponse(500, null, error.message, false));
  }
};

export const updateCommentTask = async (req, res) => {
  const session = await mongoose.startSession();

  try {
    const { taskId, commentId } = req.params;
    const { message } = req.body;

    const userId = req.user.userId.toString();

    let updatedComment;
    let uniqueRecipients = [];
    let userName;

    // =====================================================
    // STEP 1: Validate message
    // =====================================================

    if (!message || !message.trim()) {
      return res
        .status(400)
        .json(new ApiResponse(400, null, "Message is required", false));
    }

    // =====================================================
    // STEP 2: Validate Task ID
    // =====================================================

    if (!mongoose.Types.ObjectId.isValid(taskId)) {
      return res
        .status(400)
        .json(new ApiResponse(400, null, "Invalid task id", false));
    }

    // =====================================================
    // STEP 3: Validate Comment ID
    // =====================================================

    if (!mongoose.Types.ObjectId.isValid(commentId)) {
      return res
        .status(400)
        .json(new ApiResponse(400, null, "Invalid comment id", false));
    }

    // =====================================================
    // TRANSACTION
    // =====================================================

    await session.withTransaction(async () => {
      // ===================================================
      // STEP 4: Find current user
      // ===================================================

      const user = await User.findById(userId).select("name").session(session);

      if (!user) {
        const error = new Error("User not found");
        error.statusCode = 404;
        throw error;
      }

      userName = user.name;

      // ===================================================
      // STEP 5: Find task
      // ===================================================

      const task = await SingleTodo.findOne({
        _id: taskId,
        isDeleted: false,
        isArchived: false,
      }).session(session);

      if (!task) {
        const error = new Error("Task not found");
        error.statusCode = 404;
        throw error;
      }

      // ===================================================
      // STEP 6: Check owner
      // ===================================================

      const isOwner = task.createdBy.toString() === userId;

      // ===================================================
      // STEP 7: Check participant
      // ===================================================

      const isParticipant = task.participants?.some(
        (participant) => participant.user.toString() === userId
      );

      // Owner OR participant can access task
      if (!isOwner && !isParticipant) {
        const error = new Error("Access denied");
        error.statusCode = 403;
        throw error;
      }

      // ===================================================
      // STEP 8: Find comment
      // ===================================================

      const comment = task.comments.id(commentId);

      if (!comment) {
        const error = new Error("Comment not found");
        error.statusCode = 404;
        throw error;
      }

      // ===================================================
      // STEP 9: Check comment ownership
      // ===================================================

      const isCommentOwner = comment.user.toString() === userId;

      if (!isCommentOwner) {
        const error = new Error("You can only update your own comment");

        error.statusCode = 403;
        throw error;
      }

      // ===================================================
      // STEP 10: Update comment
      // ===================================================

      comment.message = message.trim();
      comment.updatedAt = new Date();

      await task.save({ session });

      // Convert subdocument into plain object
      // so it can safely be emitted through Socket.io
      updatedComment = comment.toObject();

      // ===================================================
      // STEP 11: Build all recipients
      // =====================================================

      const recipients = [
        // Task owner
        task.createdBy.toString(),

        // Task participants
        ...(task.participants || []).map((participant) =>
          participant.user.toString()
        ),
      ];

      // =====================================================
      // STEP 12: Exclude users
      // =====================================================

      const excludedUsers = new Set([
        // User who made the request
        userId,

        // User who owns the comment
        comment.user.toString(),
      ]);

      // =====================================================
      // STEP 13: Remove duplicates + excluded users
      // =====================================================

      uniqueRecipients = [...new Set(recipients)].filter(
        (recipientId) => !excludedUsers.has(recipientId)
      );

      // =====================================================
      // STEP 14: Create notifications
      // =====================================================

      if (uniqueRecipients.length > 0) {
        const notifications = uniqueRecipients.map((recipientId) => ({
          user: recipientId,
          sender: userId,
          todo: task._id,

          type: "COMMENT_UPDATED",

          title: "Comment updated",

          message: `${user.name} updated a comment on the task.`,
        }));

        await Notification.insertMany(notifications, { session });
      }

      // =====================================================
      // STEP 15: Create activities
      // =====================================================

      if (uniqueRecipients.length > 0) {
        const activities = uniqueRecipients.map((recipientId) => ({
          todo: task._id,

          actor: userId,

          targetUser: recipientId,

          type: "TASK_COMMENT_UPDATED",

          message: `${user.name} updated a comment on the task.`,
        }));

        await TaskActivity.insertMany(activities, { session });
      }
    });

    // =====================================================
    // STEP 16: Get Socket.io instance
    // =====================================================

    // =====================================================
    // STEP 17: Emit real-time events
    // =====================================================

    if (uniqueRecipients.length > 0) {
      uniqueRecipients.forEach((recipientId) => {
        // =================================================
        // Notification event
        // =================================================

        io.to(`user:${recipientId}`).emit("notification:new", {
          type: "COMMENT_UPDATED",

          title: "Comment updated",

          message: `${userName} updated a comment on the task.`,

          sender: {
            _id: userId,
            name: userName,
          },

          todo: taskId,

          comment: updatedComment,

          createdAt: new Date(),
        });

        // =================================================
        // Activity event
        // =================================================

        io.to(`user:${recipientId}`).emit("activity:new", {
          type: "TASK_COMMENT_UPDATED",

          message: `${userName} updated a comment on the task.`,

          actor: {
            _id: userId,
            name: userName,
          },

          targetUser: recipientId,

          todo: taskId,

          comment: updatedComment,

          createdAt: new Date(),
        });
      });
    }

    // =====================================================
    // STEP 18: Success response
    // =====================================================

    return res
      .status(200)
      .json(
        new ApiResponse(
          200,
          updatedComment,
          "Comment updated successfully",
          true
        )
      );
  } catch (error) {
    console.error("Update Comment Task Error:", error);

    return res
      .status(error.statusCode || 500)
      .json(
        new ApiResponse(
          error.statusCode || 500,
          null,
          error.message || "Internal server error",
          false
        )
      );
  } finally {
    await session.endSession();
  }
};
export const deleteCommentTask = async (req, res) => {
  const session = await mongoose.startSession();

  let uniqueRecipients = [];
  let deletedComment = null;
  let userName = null;

  try {
    const { taskId, commentId } = req.params;
    const userId = req.user.userId.toString();

    // =====================================================
    // STEP 1: Validate IDs
    // =====================================================

    if (
      !mongoose.Types.ObjectId.isValid(taskId) ||
      !mongoose.Types.ObjectId.isValid(commentId)
    ) {
      return res
        .status(400)
        .json(new ApiResponse(400, null, "Invalid task or comment ID", false));
    }

    // =====================================================
    // STEP 2: Transaction
    // =====================================================

    await session.withTransaction(async () => {
      // =====================================================
      // STEP 3: Find authenticated user
      // =====================================================

      const user = await User.findById(userId)
        .select("name email profileImage")
        .session(session);

      if (!user) {
        const error = new Error("User not found");
        error.statusCode = 404;
        throw error;
      }

      userName = user.name;

      // =====================================================
      // STEP 4: Find task
      // =====================================================

      const task = await SingleTodo.findOne({
        _id: taskId,
        isDeleted: false,
        isArchived: false,
      }).session(session);

      if (!task) {
        const error = new Error("Task not found");
        error.statusCode = 404;
        throw error;
      }

      // =====================================================
      // STEP 5: Check authorization
      // =====================================================

      const isOwner = task.createdBy.toString() === userId;

      const isParticipant = task.participants?.some(
        (participant) => participant.user.toString() === userId
      );

      if (!isOwner && !isParticipant) {
        const error = new Error("Access denied");
        error.statusCode = 403;
        throw error;
      }

      // =====================================================
      // STEP 6: Find comment
      // =====================================================

      const comment = await Comment.findOne({
        _id: commentId,
        todo: taskId,
        createdBy: userId,
        isDeleted: false,
      }).session(session);

      if (!comment) {
        const error = new Error(
          "Comment not found or you are not allowed to delete it"
        );

        error.statusCode = 404;
        throw error;
      }

      // =====================================================
      // STEP 7: Soft delete comment
      // =====================================================

      comment.isDeleted = true;

      // If your Comment schema has deletedAt,
      // you can also use:
      //
      // comment.deletedAt = new Date();

      await comment.save({ session });

      // =====================================================
      // STEP 8: Remove comment ID from task.comments
      // =====================================================

      const updatedTask = await SingleTodo.findOneAndUpdate(
        {
          _id: taskId,
          isDeleted: false,
          isArchived: false,
        },
        {
          $pull: {
            comments: comment._id,
          },
        },
        {
          new: true,
          session,
        }
      );

      if (!updatedTask) {
        const error = new Error("Failed to update task comments");

        error.statusCode = 500;
        throw error;
      }

      // =====================================================
      // STEP 9: Prepare deleted comment response
      // =====================================================

      deletedComment = {
        _id: comment._id,
        todo: comment.todo,
        createdBy: comment.createdBy,
        isDeleted: true,
      };

      // =====================================================
      // STEP 10: Get unique notification recipients
      // =====================================================

      uniqueRecipients = [
        ...new Set(
          [
            // Task owner
            task.createdBy.toString(),

            // Task participants
            ...(task.participants || []).map((participant) =>
              participant.user.toString()
            ),
          ].filter((recipientId) => recipientId !== userId)
        ),
      ];

      // =====================================================
      // STEP 11: Create Notifications
      // =====================================================

      if (uniqueRecipients.length > 0) {
        const notifications = uniqueRecipients.map((recipientId) => ({
          user: recipientId,
          sender: userId,
          type: "COMMENT_DELETED",
          title: "Comment Deleted",
          message: `${userName} deleted a comment from task "${task.title}"`,
          todo: taskId,
        }));

        await Notification.insertMany(notifications, {
          session,
        });
      }

      // =====================================================
      // STEP 12: Create Task Activities
      // =====================================================

      if (uniqueRecipients.length > 0) {
        const activities = uniqueRecipients.map((recipientId) => ({
          todo: taskId,
          actor: userId,
          targetUser: recipientId,
          type: "COMMENT_DELETED",
          message: `${userName} deleted a comment from task "${task.title}"`,
        }));

        await TaskActivity.insertMany(activities, {
          session,
        });
      }
    });

    // =====================================================
    // STEP 13: Emit Socket.IO events
    // =====================================================

    if (uniqueRecipients.length > 0) {
      uniqueRecipients.forEach((recipientId) => {
        // =================================================
        // Notification event
        // =================================================

        io.to(`user:${recipientId}`).emit("notification:new", {
          type: "COMMENT_DELETED",
          title: "Comment Deleted",
          message: `${userName} deleted a comment from the task.`,
          sender: {
            _id: userId,
            name: userName,
          },
          todo: taskId,
          comment: deletedComment,
          createdAt: new Date(),
        });

        // =================================================
        // Activity event
        // =================================================

        io.to(`user:${recipientId}`).emit("activity:new", {
          type: "COMMENT_DELETED",
          message: `${userName} deleted a comment from the task.`,
          actor: {
            _id: userId,
            name: userName,
          },
          targetUser: recipientId,
          todo: taskId,
          comment: deletedComment,
          createdAt: new Date(),
        });
      });
    }

    // =====================================================
    // STEP 14: Success response
    // =====================================================

    return res.status(200).json(
      new ApiResponse(
        200,
        {
          comment: deletedComment,
        },
        "Comment deleted successfully",
        true
      )
    );
  } catch (error) {
    // =====================================================
    // ERROR HANDLING
    // =====================================================

    console.error("Delete comment error:", error);

    return res
      .status(error.statusCode || 500)
      .json(
        new ApiResponse(
          error.statusCode || 500,
          null,
          error.message || "Failed to delete comment",
          false
        )
      );
  } finally {
    // =====================================================
    // STEP 15: Close MongoDB session
    // =====================================================

    await session.endSession();
  }
};

export const getSingleTaskProgress = async (req, res) => {
  try {
    const { taskId } = req.params;
    const userId = req.user?.userId;

    if (!userId) {
      return res
        .status(401)
        .json(new ApiResponse(401, null, "Unauthorized", false));
    }

    if (!mongoose.Types.ObjectId.isValid(taskId)) {
      return res
        .status(400)
        .json(new ApiResponse(400, null, "Invalid task id", false));
    }

    const task = await Todo.findOne({
      _id: taskId,
      createdBy: userId,
      isDeleted: false,
      isArchived: false,
    }).select(
      "title description priority estimatedHours deadline status tags createdBy"
    );

    if (!task) {
      return res
        .status(404)
        .json(new ApiResponse(404, null, "Task not found", false));
    }

    let progress = 0;

    switch (task.status) {
      case "START":
        progress = 0;
        break;

      case "PENDING":
        progress = 25;
        break;

      case "ON_GOING":
        progress = 50;
        break;

      case "COMPLETED":
        progress = 100;
        break;

      case "IN_COMPLETE":
        progress = 0;
        break;

      default:
        progress = 0;
    }

    const isOverdue =
      task.deadline &&
      new Date(task.deadline) < new Date() &&
      task.status !== "COMPLETED";

    return res.status(200).json(
      new ApiResponse(
        200,
        {
          taskId: task._id,
          title: task.title,
          status: task.status,
          priority: task.priority,
          progress,
          isCompleted: task.status === "COMPLETED",
          isOverdue: Boolean(isOverdue),
          deadline: task.deadline,
          estimatedHours: task.estimatedHours,
          tags: task.tags,
        },
        "Single task progress fetched successfully",
        true
      )
    );
  } catch (error) {
    console.error("getSingleTaskProgress error:", error);

    return res
      .status(500)
      .json(
        new ApiResponse(
          500,
          null,
          "Failed to fetch single task progress",
          false
        )
      );
  }
};

// ============================================================
// GET SINGLE TASK HISTORY
// ============================================================

export const getSingleTaskHistory = async (req, res) => {
  try {
    const { taskId } = req.params;
    const userId = req.user?.userId;

    if (!userId) {
      return res
        .status(401)
        .json(new ApiResponse(401, null, "Unauthorized", false));
    }

    if (!mongoose.Types.ObjectId.isValid(taskId)) {
      return res
        .status(400)
        .json(new ApiResponse(400, null, "Invalid task id", false));
    }

    const task = await Todo.findOne({
      _id: taskId,
      createdBy: userId,
      isDeleted: false,
      isArchived: false,
    }).select("_id title status createdBy");

    if (!task) {
      return res
        .status(404)
        .json(new ApiResponse(404, null, "Task not found", false));
    }

    const activities = await TaskActivity.find({
      todo: taskId,
    })
      .populate("actor", "name profileImage")
      .sort({ createdAt: -1 })
      .lean();

    return res.status(200).json(
      new ApiResponse(
        200,
        {
          task: {
            id: task._id,
            title: task.title,
            status: task.status,
          },
          activities,
        },
        "Single task history fetched successfully",
        true
      )
    );
  } catch (error) {
    console.error("getSingleTaskHistory error:", error);

    return res
      .status(500)
      .json(
        new ApiResponse(500, null, "Failed to fetch single task history", false)
      );
  }
};

// ============================================================
// REORDER SINGLE TASKS
// ============================================================

export const reorderSingleTasks = async (req, res) => {
  const session = await mongoose.startSession();

  try {
    const userId = req.user?.userId;
    const { taskIds } = req.body;

    if (!userId) {
      return res
        .status(401)
        .json(new ApiResponse(401, null, "Unauthorized", false));
    }

    if (!Array.isArray(taskIds) || taskIds.length === 0) {
      return res
        .status(400)
        .json(
          new ApiResponse(400, null, "taskIds must be a non-empty array", false)
        );
    }

    const invalidTaskId = taskIds.find(
      (id) => !mongoose.Types.ObjectId.isValid(id)
    );

    if (invalidTaskId) {
      return res
        .status(400)
        .json(
          new ApiResponse(400, null, "One or more task ids are invalid", false)
        );
    }

    const uniqueTaskIds = new Set(taskIds.map(String));

    if (uniqueTaskIds.size !== taskIds.length) {
      return res
        .status(400)
        .json(
          new ApiResponse(
            400,
            null,
            "Duplicate task ids are not allowed",
            false
          )
        );
    }

    const tasks = await Todo.find({
      _id: { $in: taskIds },
      createdBy: userId,
      isDeleted: false,
      isArchived: false,
    })
      .select("_id title order")
      .session(session);

    if (tasks.length !== taskIds.length) {
      return res
        .status(403)
        .json(
          new ApiResponse(
            403,
            null,
            "One or more tasks do not belong to you",
            false
          )
        );
    }

    const user = await User.findById(userId).select("name").session(session);

    if (!user) {
      return res
        .status(404)
        .json(new ApiResponse(404, null, "User not found", false));
    }

    await session.withTransaction(async () => {
      const operations = taskIds.map((taskId, index) => ({
        updateOne: {
          filter: {
            _id: taskId,
            createdBy: userId,
            isDeleted: false,
            isArchived: false,
          },
          update: {
            $set: {
              order: index,
            },
          },
        },
      }));

      await Todo.bulkWrite(operations, {
        session,
      });

      await TaskActivity.create(
        [
          {
            todo: taskIds[0],
            actor: userId,
            actorName: user.name,
            type: "TASK_UPDATED",
            message: "Single tasks reordered",
            metadata: {
              action: "REORDER",
              taskIds,
            },
          },
        ],
        { session }
      );
    });

    await Notification.create({
      recipient: userId,
      sender: userId,
      todo: taskIds[0],
      title: "Tasks reordered",
      message: "Your single tasks were reordered successfully.",
      type: "TASK_UPDATED",
      metadata: {
        action: "REORDER",
        taskIds,
      },
    });

    return res.status(200).json(
      new ApiResponse(
        200,
        {
          taskIds,
          count: taskIds.length,
        },
        "Single tasks reordered successfully",
        true
      )
    );
  } catch (error) {
    console.error("reorderSingleTasks error:", error);

    return res
      .status(500)
      .json(
        new ApiResponse(500, null, "Failed to reorder single tasks", false)
      );
  } finally {
    await session.endSession();
  }
};

// ============================================================
// SEARCH SINGLE TASKS
// ============================================================

export const searchSingleTasks = async (req, res) => {
  try {
    const userId = req.user?.userId;

    const { search, page = 1, limit = 10 } = req.query;

    if (!userId) {
      return res
        .status(401)
        .json(new ApiResponse(401, null, "Unauthorized", false));
    }

    if (!search?.trim()) {
      return res
        .status(400)
        .json(new ApiResponse(400, null, "Search query is required", false));
    }

    const pageNumber = Math.max(Number(page), 1);
    const limitNumber = Math.min(Math.max(Number(limit), 1), 100);

    const skip = (pageNumber - 1) * limitNumber;

    const searchRegex = new RegExp(search.trim(), "i");

    const filter = {
      createdBy: userId,
      isDeleted: false,
      isArchived: false,
      $or: [
        {
          title: searchRegex,
        },
        {
          description: searchRegex,
        },
        {
          tags: searchRegex,
        },
      ],
    };

    const [tasks, totalTasks] = await Promise.all([
      Todo.find(filter)
        .sort({
          order: 1,
          createdAt: -1,
        })
        .skip(skip)
        .limit(limitNumber)
        .lean(),

      Todo.countDocuments(filter),
    ]);

    const totalPages = Math.ceil(totalTasks / limitNumber);

    return res.status(200).json(
      new ApiResponse(
        200,
        {
          tasks,
          search: search.trim(),
          pagination: {
            currentPage: pageNumber,
            limit: limitNumber,
            totalTasks,
            totalPages,
            hasNextPage: pageNumber < totalPages,
            hasPreviousPage: pageNumber > 1,
          },
        },
        "Single tasks searched successfully",
        true
      )
    );
  } catch (error) {
    console.error("searchSingleTasks error:", error);

    return res
      .status(500)
      .json(new ApiResponse(500, null, "Failed to search single tasks", false));
  }
};

// ============================================================
// FILTER SINGLE TASKS
// ============================================================

export const filterSingleTasks = async (req, res) => {
  try {
    const userId = req.user?.userId;

    const {
      status,
      priority,
      overdue,
      tag,
      deadlineFrom,
      deadlineTo,
      page = 1,
      limit = 10,
      sortOrder = "asc",
    } = req.query;

    if (!userId) {
      return res
        .status(401)
        .json(new ApiResponse(401, null, "Unauthorized", false));
    }

    const allowedStatuses = [
      "START",
      "PENDING",
      "ON_GOING",
      "COMPLETED",
      "IN_COMPLETE",
    ];

    const allowedPriorities = ["LOW", "MEDIUM", "HIGH"];

    if (status && !allowedStatuses.includes(status)) {
      return res
        .status(400)
        .json(
          new ApiResponse(
            400,
            null,
            `Invalid status. Allowed values: ${allowedStatuses.join(", ")}`,
            false
          )
        );
    }

    if (priority && !allowedPriorities.includes(priority)) {
      return res
        .status(400)
        .json(
          new ApiResponse(
            400,
            null,
            `Invalid priority. Allowed values: ${allowedPriorities.join(", ")}`,
            false
          )
        );
    }

    if (!["asc", "desc"].includes(sortOrder)) {
      return res
        .status(400)
        .json(
          new ApiResponse(400, null, "sortOrder must be asc or desc", false)
        );
    }

    const pageNumber = Math.max(Number(page), 1);

    const limitNumber = Math.min(Math.max(Number(limit), 1), 100);

    const skip = (pageNumber - 1) * limitNumber;

    const filter = {
      createdBy: userId,
      isDeleted: false,
      isArchived: false,
    };

    if (status) {
      filter.status = status;
    }

    if (priority) {
      filter.priority = priority;
    }

    if (tag?.trim()) {
      filter.tags = {
        $regex: new RegExp(`^${tag.trim()}$`, "i"),
      };
    }

    if (deadlineFrom || deadlineTo) {
      filter.deadline = {};

      if (deadlineFrom) {
        const from = new Date(deadlineFrom);

        if (Number.isNaN(from.getTime())) {
          return res
            .status(400)
            .json(new ApiResponse(400, null, "Invalid deadlineFrom", false));
        }

        filter.deadline.$gte = from;
      }

      if (deadlineTo) {
        const to = new Date(deadlineTo);

        if (Number.isNaN(to.getTime())) {
          return res
            .status(400)
            .json(new ApiResponse(400, null, "Invalid deadlineTo", false));
        }

        filter.deadline.$lte = to;
      }
    }

    if (overdue === "true") {
      filter.deadline = {
        ...(filter.deadline || {}),
        $lt: new Date(),
      };

      filter.status = {
        $ne: "COMPLETED",
      };
    }

    const direction = sortOrder === "asc" ? 1 : -1;

    const [tasks, totalTasks] = await Promise.all([
      Todo.find(filter)
        .sort({
          deadline: direction,
          order: 1,
          _id: -1,
        })
        .skip(skip)
        .limit(limitNumber)
        .lean(),

      Todo.countDocuments(filter),
    ]);

    const totalPages = Math.ceil(totalTasks / limitNumber);

    return res.status(200).json(
      new ApiResponse(
        200,
        {
          tasks,
          filters: {
            status: status || null,
            priority: priority || null,
            overdue: overdue === "true",
            tag: tag || null,
            deadlineFrom: deadlineFrom || null,
            deadlineTo: deadlineTo || null,
          },
          pagination: {
            currentPage: pageNumber,
            limit: limitNumber,
            totalTasks,
            totalPages,
            hasNextPage: pageNumber < totalPages,
            hasPreviousPage: pageNumber > 1,
          },
        },
        "Single tasks filtered successfully",
        true
      )
    );
  } catch (error) {
    console.error("filterSingleTasks error:", error);

    return res
      .status(500)
      .json(new ApiResponse(500, null, "Failed to filter single tasks", false));
  }
};

// ============================================================
// GET OVERDUE SINGLE TASKS
// ============================================================

export const getOverdueSingleTasks = async (req, res) => {
  try {
    const userId = req.user?.userId;

    const { page = 1, limit = 10, sortOrder = "asc" } = req.query;

    if (!userId) {
      return res
        .status(401)
        .json(new ApiResponse(401, null, "Unauthorized", false));
    }

    if (!["asc", "desc"].includes(sortOrder)) {
      return res
        .status(400)
        .json(
          new ApiResponse(400, null, "sortOrder must be asc or desc", false)
        );
    }

    const pageNumber = Math.max(Number(page), 1);

    const limitNumber = Math.min(Math.max(Number(limit), 1), 100);

    const skip = (pageNumber - 1) * limitNumber;

    const filter = {
      createdBy: userId,
      isDeleted: false,
      isArchived: false,
      deadline: {
        $lt: new Date(),
      },
      status: {
        $ne: "COMPLETED",
      },
    };

    const direction = sortOrder === "asc" ? 1 : -1;

    const [tasks, totalTasks] = await Promise.all([
      Todo.find(filter)
        .sort({
          deadline: direction,
          order: 1,
        })
        .skip(skip)
        .limit(limitNumber)
        .lean(),

      Todo.countDocuments(filter),
    ]);

    const now = Date.now();

    const overdueTasks = tasks.map((task) => {
      const deadline = new Date(task.deadline).getTime();

      const overdueMilliseconds = now - deadline;

      const overdueHours = Math.floor(overdueMilliseconds / (1000 * 60 * 60));

      const overdueDays = Math.floor(overdueHours / 24);

      return {
        ...task,
        overdueHours,
        overdueDays,
      };
    });

    const totalPages = Math.ceil(totalTasks / limitNumber);

    return res.status(200).json(
      new ApiResponse(
        200,
        {
          tasks: overdueTasks,
          pagination: {
            currentPage: pageNumber,
            limit: limitNumber,
            totalTasks,
            totalPages,
            hasNextPage: pageNumber < totalPages,
            hasPreviousPage: pageNumber > 1,
          },
        },
        "Overdue single tasks fetched successfully",
        true
      )
    );
  } catch (error) {
    console.error("getOverdueSingleTasks error:", error);

    return res
      .status(500)
      .json(
        new ApiResponse(
          500,
          null,
          "Failed to fetch overdue single tasks",
          false
        )
      );
  }
};

// ============================================================
// SORT SINGLE TASKS
// ============================================================

export const sortSingleTasks = async (req, res) => {
  try {
    const userId = req.user?.userId;

    const {
      sortBy = "createdAt",
      sortOrder = "desc",
      page = 1,
      limit = 10,
    } = req.query;

    if (!userId) {
      return res
        .status(401)
        .json(new ApiResponse(401, null, "Unauthorized", false));
    }

    const allowedSortFields = [
      "createdAt",
      "updatedAt",
      "deadline",
      "priority",
      "status",
      "title",
      "estimatedHours",
      "order",
    ];

    if (!allowedSortFields.includes(sortBy)) {
      return res
        .status(400)
        .json(
          new ApiResponse(
            400,
            null,
            `Invalid sortBy. Allowed values: ${allowedSortFields.join(", ")}`,
            false
          )
        );
    }

    if (!["asc", "desc"].includes(sortOrder)) {
      return res
        .status(400)
        .json(
          new ApiResponse(400, null, "sortOrder must be asc or desc", false)
        );
    }

    const pageNumber = Math.max(Number(page), 1);

    const limitNumber = Math.min(Math.max(Number(limit), 1), 100);

    const skip = (pageNumber - 1) * limitNumber;

    const direction = sortOrder === "asc" ? 1 : -1;

    const filter = {
      createdBy: userId,
      isDeleted: false,
      isArchived: false,
    };

    const [tasks, totalTasks] = await Promise.all([
      Todo.find(filter)
        .sort({
          [sortBy]: direction,
          _id: -1,
        })
        .skip(skip)
        .limit(limitNumber)
        .lean(),

      Todo.countDocuments(filter),
    ]);

    const totalPages = Math.ceil(totalTasks / limitNumber);

    return res.status(200).json(
      new ApiResponse(
        200,
        {
          tasks,
          sorting: {
            sortBy,
            sortOrder,
          },
          pagination: {
            currentPage: pageNumber,
            limit: limitNumber,
            totalTasks,
            totalPages,
            hasNextPage: pageNumber < totalPages,
            hasPreviousPage: pageNumber > 1,
          },
        },
        "Single tasks sorted successfully",
        true
      )
    );
  } catch (error) {
    console.error("sortSingleTasks error:", error);

    return res
      .status(500)
      .json(new ApiResponse(500, null, "Failed to sort single tasks", false));
  }
};

// ============================================================
//  TODO:  SOLO TASKS ARCHIVED AND DELETED CONTROLLER FUNCTIONS
// TODO: TO CHACHE DATA USE REDIS WITH THIER KEYS
// ============================================================

export const getSoloArchivedTask = async (req, res) => {
  try {
    const { id } = req.userId;

    //validate the the id
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res
        .status(403)
        .json(new ApiResponse(403, null, "Id is not valid", false));
    }
    // check the data exist inside redis (cache hit)
    const solo_archived_task = await getCache(soloArchiveKey);
    if (solo_archived_task) {
      return res
        .status(200)
        .json(
          new ApiResponse(
            200,
            { data: solo_archived_task },
            "Data retreived successfully",
            true
          )
        );
    }

    //if chache misss fetch the data from db and set it into redis cache
    let soloArchivedTask = await SingleTodo.findOne({
      _id: id,
      isArchived: true,
    }).lean();

    if (!soloArchivedTask) {
      return res
        .status(404)
        .json(new ApiResponse(404, null, "Data not found", false));
    }

    //set it into the cache
    await setCache(soloArchiveKey, soloArchiveKey, 500);

    return res
      .status(200)
      .json(
        new ApiResponse(
          200,
          { data: soloArchivedTask },
          "Data retrived successfully",
          true
        )
      );
  } catch (error) {
    return res
      .status(500)
      .json(new ApiResponse(500, null, error.message, false));
  }
};
export const getSoloArchiedTasks = async (req, res) => {
  try {
    // get the data from cahce redis
    const solo_Tasks_Data = await getCache(soloArchiveListKey);
    if (solo_Tasks_Data) {
      console.log(green("Get the data from redis caching"));
      return res
        .status(200)
        .json(
          new ApiResponse(
            200,
            { data: solo_Tasks_Data },
            "Data retreived successfully",
            true
          )
        );
    }

    const archived_Tasks = await SingleTodo.find({
      isArchived: true,
    }).lean();
    if (!archived_Tasks) {
      return res
        .status(404)
        .json(new ApiResponse(404, null, "Data not found", false));
    }

    await setCache(soloArchiveListKey, archived_Tasks, 500);

    return res
      .status(200)
      .json(
        new ApiResponse(
          200,
          { data: archived_Tasks },
          "Data retreived successfully",
          true
        )
      );
  } catch (error) {
    return res
      .status(500)
      .json(new ApiResponse(500, null, error.message, false));
  }
};
export const getDeletedTask = async (req, res) => {
  const id = req.userId;
  try {
    //validate the id
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res
        .status(403)
        .json(new ApiResponse(403, null, "Id is not valid", false));
    }
    // get the data from redis cache
    const solo_deleted_task = await getCache(soloDeletedKey(id));
    if (solo_deleted_task) {
      return res
        .status(200)
        .json(
          new ApiResponse(
            200,
            { data: solo_deleted_task },
            "Data retreived successfully",
            true
          )
        );
    }

    //get data from the database
    const soloDeletedTask = await SingleTodo.findOne({
      isArchived: false,
      isDeleted: true,
      _id: id,
    }).lean();

    if (!soloDeletedTask) {
      return res
        .status(404)
        .json(new ApiResponse(404, null, "Data not found", false));
    }

    //set data inside redis cache
    await setCache(soloDeletedKey(id), soloDeletedTask, 500);

    return res
      .status(200)
      .json(
        new ApiResponse(
          200,
          { data: soloDeletedTask },
          "data retreived successfully",
          false
        )
      );
  } catch (err) {
    return res
      .status(500)
      .json(new ApiResponse(500, null, err.message, false));
  }
};
export const getDeletedTasks = async (req, res) => {
  try{
    // first get the data from redis 
    let solo_tasks_data = await getCache(soloDeletedListKey());
    if(solo_tasks_data){
      console.log(green("Get the data from redis caching"));
      return res.status(200).json(new ApiResponse(200, {data: solo_tasks_data}, "Data retreived successfully", true));
    }

    //get the data from the database
    const solo_deleted_tasks = await SingleTodo.find({isArchived: false, isDeleted: true}).lean();
    if(!solo_deleted_tasks){
      return res.status(404).json(new ApiResponse(404, null, "Data not found", false));
    }
    //set inside redis
    await setCache(soloDeletedListKey(), solo_deleted_tasks, 500);

    return res.status(200).json(new ApiResponse(200, {data: solo_deleted_tasks}, "Data retreived successfully", true));
  } catch(error){
    return res.status(500).json(new ApiResponse(500, null, error.message, false));
  }
};
