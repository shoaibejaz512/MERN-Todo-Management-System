import UserActivity, {
  USER_ACTIVITY_CATEGORIES,
  USER_ACTIVITY_EVENTS,
} from "../models/userActivity.model.js";

import ApiResponse from "../utils/ApiResponse.js";
import logger from "../utils/logger.js";

const getUserActivityHistory = async (req, res, next) => {
  try {
    // STEP 1: Get authenticated user
    const userId = req.user?.userId;

    if (!userId) {
      return res
        .status(401)
        .json(new ApiResponse(401, null, "Authentication required", false));
    }

    // STEP 2: Extract query parameters
    const {
      page = "1",
      limit = "20",
      category,
      event,
      status,
      from,
      to,
    } = req.query;

    // STEP 3: Validate pagination
    const currentPage = Number(page);
    const pageLimit = Number(limit);

    if (
      !Number.isInteger(currentPage) ||
      !Number.isInteger(pageLimit) ||
      currentPage < 1 ||
      pageLimit < 1 ||
      pageLimit > 50
    ) {
      return res
        .status(400)
        .json(
          new ApiResponse(400, null, "Invalid pagination parameters", false)
        );
    }

    // STEP 4: Validate category
    if (
      category !== undefined &&
      (typeof category !== "string" ||
        !USER_ACTIVITY_CATEGORIES.includes(category))
    ) {
      return res
        .status(400)
        .json(new ApiResponse(400, null, "Invalid activity category", false));
    }

    // STEP 5: Validate event
    if (
      event !== undefined &&
      (typeof event !== "string" || !USER_ACTIVITY_EVENTS.includes(event))
    ) {
      return res
        .status(400)
        .json(new ApiResponse(400, null, "Invalid activity event", false));
    }

    // STEP 6: Validate status
    const allowedStatuses = ["SUCCESS", "FAILED", "BLOCKED"];

    if (
      status !== undefined &&
      (typeof status !== "string" || !allowedStatuses.includes(status))
    ) {
      return res
        .status(400)
        .json(new ApiResponse(400, null, "Invalid activity status", false));
    }

    // STEP 7: Build MongoDB filter
    const filter = { userId };

    if (category) {
      filter.category = category;
    }

    if (event) {
      filter.event = event;
    }

    if (status) {
      filter.status = status;
    }

    // STEP 8: Validate date range
    if (from !== undefined || to !== undefined) {
      const dateFilter = {};

      if (from !== undefined) {
        if (typeof from !== "string" || !from.trim()) {
          return res
            .status(400)
            .json(new ApiResponse(400, null, "Invalid start date", false));
        }

        const fromDate = new Date(from);

        if (Number.isNaN(fromDate.getTime())) {
          return res
            .status(400)
            .json(new ApiResponse(400, null, "Invalid start date", false));
        }

        dateFilter.$gte = fromDate;
      }

      if (to !== undefined) {
        if (typeof to !== "string" || !to.trim()) {
          return res
            .status(400)
            .json(new ApiResponse(400, null, "Invalid end date", false));
        }

        const toDate = new Date(to);

        if (Number.isNaN(toDate.getTime())) {
          return res
            .status(400)
            .json(new ApiResponse(400, null, "Invalid end date", false));
        }

        dateFilter.$lte = toDate;
      }

      if (
        dateFilter.$gte &&
        dateFilter.$lte &&
        dateFilter.$gte > dateFilter.$lte
      ) {
        return res
          .status(400)
          .json(
            new ApiResponse(
              400,
              null,
              "Start date cannot be after end date",
              false
            )
          );
      }

      filter.occurredAt = dateFilter;
    }

    // STEP 9: Calculate pagination
    const skip = (currentPage - 1) * pageLimit;

    // STEP 10: Fetch activities and total count
    const [activities, totalActivities] = await Promise.all([
      UserActivity.find(filter)
        .select(
          "category event description status actorUserId targetUserId actorSnapshot targetSnapshot entity metadata requestId sessionId source visibility occurredAt createdAt"
        )
        .sort({ occurredAt: -1, _id: -1 })
        .skip(skip)
        .limit(pageLimit)
        .lean(),

      UserActivity.countDocuments(filter),
    ]);

    // STEP 11: Calculate pagination metadata
    const totalPages = Math.ceil(totalActivities / pageLimit);

    const pagination = {
      currentPage,
      pageLimit,
      totalActivities,
      totalPages,
      hasNextPage: currentPage < totalPages,
      hasPreviousPage: currentPage > 1,
    };

    // STEP 12: Return response
    return res.status(200).json(
      new ApiResponse(
        200,
        {
          activities,
          pagination,
        },
        "Activity history fetched successfully",
        true
      )
    );
  } catch (error) {
    logger.error("Get user activity history failed", {
      userId: req.user?.userId,
      error: error.message,
    });

    return next(error);
  }
};

export { getUserActivityHistory };
