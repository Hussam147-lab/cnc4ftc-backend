const path = require("path");
const crypto = require("crypto");
const dns = require("dns");
const express = require("express");
const cors = require("cors");
const multer = require("multer");
require("dotenv").config({ path: path.join(__dirname, ".env") });

const app = express();
const mongoose = require("mongoose");
const { rateLimit } = require("express-rate-limit");
const { Resend } = require("resend");

const resend = process.env.RESEND_API_KEY ? new Resend(process.env.RESEND_API_KEY) : null;
const EMAIL_FROM = process.env.EMAIL_FROM || "onboarding@resend.dev";
const DEFAULT_FRONTEND_URL = process.env.RENDER
  ? "https://cnc4ftc-bravebots.netlify.app"
  : "http://localhost:5173";
const FRONTEND_URL = (process.env.FRONTEND_URL || DEFAULT_FRONTEND_URL).replace(/\/$/, "");

app.use(cors());
app.use(express.json());

async function ensureManageTokens() {
  try {
    const missing = await User.find({
      pending: false,
      $or: [{ manageToken: { $exists: false } }, { manageToken: null }, { manageToken: "" }],
    });
    for (const user of missing) {
      user.manageToken = generateToken();
      if (!user.availabilityStatus) user.availabilityStatus = "available";
      await user.save();
    }
    if (missing.length > 0) {
      console.log(`Generated manage tokens for ${missing.length} existing provider(s).`);
    }
  } catch (err) {
    console.error("Failed to backfill manage tokens:", err);
  }
}

async function connectMongo() {
  try {
    await mongoose.connect(process.env.MONGO_URI);
    console.log("MongoDB Connected");
    await ensureManageTokens();
  } catch (err) {
    if (err && (err.syscall === "querySrv" || err.code === "ENOTFOUND" || err.code === "ECONNREFUSED")) {
      console.warn("Default DNS failed for MongoDB SRV lookup; retrying with 8.8.8.8 / 1.1.1.1...");
      dns.setServers(["8.8.8.8", "1.1.1.1"]);
      try {
        await mongoose.connect(process.env.MONGO_URI);
        console.log("MongoDB Connected (via fallback DNS)");
        await ensureManageTokens();
        return;
      } catch (retryErr) {
        console.error("MongoDB connection error:", retryErr);
        return;
      }
    }
    console.error("MongoDB connection error:", err);
  }
}

connectMongo();

const userSchema = new mongoose.Schema({
  teamName: { type: String, required: true },
  teamNumber: { type: Number, required: true, unique: true },
  email: { type: String, required: true, unique: true },
  insta: { type: String, required: true, unique: true },
  CNC: { type: Boolean, required: false },
  _3DPrint: { type: Boolean, required: false },
  address: { type: String, required: true, unique: true },
  position: { type: Map, of: String, required: true },
  pending: { type: Boolean, required: true },
  availabilityStatus: {
    type: String,
    enum: ["available", "busy", "unavailable"],
    default: "available",
  },
  availabilityNote: { type: String, default: "", maxlength: 200 },
  materials: { type: [String], default: [] },
  verified: { type: Boolean, default: false },
  manageToken: { type: String, unique: true, sparse: true },
});

const User = mongoose.model("User", userSchema);

const partRequestSchema = new mongoose.Schema(
  {
    trackingCode: { type: String, required: true, unique: true },
    providerId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
    providerTeamName: { type: String, required: true },
    providerTeamNumber: { type: Number, required: true },
    providerEmail: { type: String, required: true },
    providerInsta: { type: String, required: true },
    requesterTeamName: { type: String, required: true },
    requesterTeamNumber: { type: Number, required: true },
    requesterEmail: { type: String, required: true },
    requesterInsta: { type: String, default: "" },
    serviceType: { type: String, enum: ["CNC", "3D Print", "Both"], required: true },
    description: { type: String, required: true, maxlength: 1500 },
    filesLink: { type: String, default: "", maxlength: 500 },
    status: {
      type: String,
      enum: ["pending", "accepted", "in_progress", "ready", "completed", "declined"],
      default: "pending",
    },
    providerNote: { type: String, default: "", maxlength: 500 },
    statusHistory: [
      {
        status: { type: String, required: true },
        note: { type: String, default: "" },
        at: { type: Date, default: Date.now },
      },
    ],
    requesterToken: { type: String, required: true, unique: true },
    providerToken: { type: String, required: true, unique: true },
    reviewSubmitted: { type: Boolean, default: false },
  },
  { collection: "partRequests", timestamps: true }
);

const PartRequest = mongoose.model("PartRequest", partRequestSchema);

const reviewSchema = new mongoose.Schema(
  {
    requestId: { type: mongoose.Schema.Types.ObjectId, ref: "PartRequest", required: true, unique: true },
    providerId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
    requesterTeamName: { type: String, required: true },
    requesterTeamNumber: { type: Number, required: true },
    rating: { type: Number, required: true, min: 1, max: 5 },
    comment: { type: String, default: "", maxlength: 500 },
  },
  { collection: "reviews", timestamps: true }
);

const Review = mongoose.model("Review", reviewSchema);

const storage = multer.memoryStorage();
const upload = multer({ storage });

app.set("trust proxy", 1);

const rateLimitSchema = new mongoose.Schema(
  {
    _id: { type: String, required: true },
    totalHits: { type: Number, required: true },
    resetTime: { type: Date, required: true, expires: 0 },
  },
  { collection: "rateLimits", versionKey: false }
);

const RateLimitRecord = mongoose.model("RateLimitRecord", rateLimitSchema);

class MongooseRateLimitStore {
  constructor(windowMs, prefix = "") {
    this.windowMs = windowMs;
    this.prefix = prefix;
    this.localKeys = false;
  }

  init(options) {
    this.windowMs = options.windowMs;
  }

  prefixKey(key) {
    return `${this.prefix}${key}`;
  }

  async get(key) {
    const now = new Date();
    const doc = await RateLimitRecord.findOne({
      _id: this.prefixKey(key),
      resetTime: { $gt: now },
    }).lean();
    if (!doc) return undefined;
    return { totalHits: doc.totalHits, resetTime: doc.resetTime };
  }

  async increment(key) {
    const now = new Date();
    const nextResetTime = new Date(now.getTime() + this.windowMs);
    const fullKey = this.prefixKey(key);
    const update = [
      {
        $set: {
          totalHits: {
            $cond: [
              { $and: [{ $gt: ["$resetTime", now] }, { $gt: ["$totalHits", 0] }] },
              { $add: ["$totalHits", 1] },
              1,
            ],
          },
          resetTime: {
            $cond: [
              { $and: [{ $gt: ["$resetTime", now] }, { $gt: ["$totalHits", 0] }] },
              "$resetTime",
              nextResetTime,
            ],
          },
        },
      },
    ];
    const options = {
      upsert: true,
      returnDocument: "after",
      updatePipeline: true,
    };

    let doc;
    try {
      doc = await RateLimitRecord.findOneAndUpdate({ _id: fullKey }, update, options).lean();
    } catch (err) {
      if (err && err.code === 11000) {
        doc = await RateLimitRecord.findOneAndUpdate({ _id: fullKey }, update, options).lean();
      } else {
        throw err;
      }
    }

    return { totalHits: doc.totalHits, resetTime: doc.resetTime };
  }

  async decrement(key) {
    const now = new Date();
    await RateLimitRecord.updateOne(
      { _id: this.prefixKey(key), resetTime: { $gt: now }, totalHits: { $gt: 0 } },
      { $inc: { totalHits: -1 } }
    );
  }

  async resetKey(key) {
    await RateLimitRecord.deleteOne({ _id: this.prefixKey(key) });
  }

  async resetAll() {
    if (this.prefix) {
      await RateLimitRecord.deleteMany({ _id: { $regex: `^${this.prefix}` } });
    } else {
      await RateLimitRecord.deleteMany({});
    }
  }
}

const uploadLimiter = rateLimit({
  windowMs: 3 * 60 * 60 * 1000,
  limit: 2,
  message: "Too many submissions from this IP, please try again later.",
  store: new MongooseRateLimitStore(3 * 60 * 60 * 1000, "upload:"),
});

const requestLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 6,
  message: { message: "Too many part requests from this IP, please try again later." },
  store: new MongooseRateLimitStore(60 * 60 * 1000, "request:"),
});

const manageLinkLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 3,
  message: { message: "Too many manage-link requests from this IP, please try again later." },
  store: new MongooseRateLimitStore(60 * 60 * 1000, "manage-link:"),
});

app.use("/try-upload", uploadLimiter);
app.post("/requests", requestLimiter);
app.post("/teams/:teamNumber/send-manage-link", manageLinkLimiter);

let statsCache = { data: null, expiresAt: 0 };
const STATS_CACHE_TTL_MS = 60 * 1000;

function invalidateStatsCache() {
  statsCache = { data: null, expiresAt: 0 };
}

const ALLOWED_MATERIALS = new Set([
  "Aluminum",
  "Polycarbonate",
  "Acrylic",
  "PLA / PETG",
  "ABS / ASA",
  "TPU",
  "Nylon / CF",
  "Wood / MDF",
]);

function sanitizeMaterials(raw) {
  let list = raw;
  if (typeof raw === "string") {
    try {
      list = JSON.parse(raw);
    } catch {
      list = raw.split(",").map((s) => s.trim());
    }
  }
  if (!Array.isArray(list)) return [];
  const unique = [];
  for (const item of list) {
    if (typeof item === "string" && ALLOWED_MATERIALS.has(item) && !unique.includes(item)) {
      unique.push(item);
    }
  }
  return unique;
}

function serializePublicUser(doc) {
  const obj = typeof doc.toObject === "function" ? doc.toObject() : { ...doc };
  delete obj.manageToken;
  obj.availabilityStatus = obj.availabilityStatus || "available";
  obj.availabilityNote = obj.availabilityNote || "";
  obj.materials = Array.isArray(obj.materials) ? obj.materials : [];
  obj.verified = Boolean(obj.verified);
  return obj;
}

const STATUS_LABELS = {
  pending: "Pending Approval",
  accepted: "Accepted",
  in_progress: "In Progress",
  ready: "Ready for Pickup / Shipping",
  completed: "Completed",
  declined: "Declined",
};

const ALLOWED_TRANSITIONS = {
  pending: ["accepted", "declined"],
  accepted: ["in_progress", "ready", "completed", "declined"],
  in_progress: ["ready", "completed"],
  ready: ["completed"],
  completed: [],
  declined: [],
};

function generateToken() {
  return crypto.randomBytes(24).toString("hex");
}

function generateTrackingCode() {
  return `CNC-${crypto.randomBytes(3).toString("hex").toUpperCase()}`;
}

function isValidEmail(email) {
  return typeof email === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim());
}

function isValidHttpUrl(url) {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function serializeOrder(doc) {
  const obj = typeof doc.toObject === "function" ? doc.toObject() : { ...doc };
  delete obj.requesterToken;
  delete obj.providerToken;
  return obj;
}

async function sendResendEmail({ to, replyTo, subject, text }) {
  if (!resend || !to) return false;
  try {
    const result = await resend.emails.send({
      from: EMAIL_FROM,
      to,
      replyTo,
      subject,
      text,
    });
    if (result && result.error) {
      console.error("Resend rejected email:", result.error);
      return false;
    }
    return true;
  } catch (err) {
    console.error("Error sending email:", err);
    return false;
  }
}

async function addUser(tmName, tmNum, eml, insta, cnc, _3dprnt, add, pos, materialsRaw) {
  try {
    const truePos = JSON.parse(pos);
    const newUser = new User({
      teamName: tmName,
      teamNumber: tmNum,
      email: eml,
      insta,
      CNC: cnc,
      _3DPrint: _3dprnt,
      address: add,
      position: { lat: truePos.lat, long: truePos.long },
      materials: sanitizeMaterials(materialsRaw),
      pending: true,
    });
    await newUser.save();
    return true;
  } catch (err) {
    console.error(err);
    return false;
  }
}

app.post("/try-upload", upload.single("file"), async (req, res) => {
  const added = await addUser(
    req.body.teamName,
    req.body.teamNumber,
    req.body.email,
    req.body.insta,
    req.body.hasCNC,
    req.body.has3DPrint,
    req.body.address,
    req.body.position,
    req.body.materials
  );

  res.json({ userAdded: added });

  if (added) {
    console.log(`Added user: ${req.body.teamName} #${req.body.teamNumber}`);
    await sendResendEmail({
      to: process.env.EMAIL_USER,
      replyTo: req.body.email,
      subject: "Request",
      text: `Request from ${req.body.teamName} #${req.body.teamNumber}\n\nI would like to have my location shown on the map`,
    });
  }
});

app.post("/check-pass", (req, res) => {
  try {
    const data = req.body;
    res.json({ val: data.password === process.env.ADMIN_PASSWORD });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Unexpected Error" });
  }
});

app.post("/request-accept", async (req, res) => {
  try {
    const data = req.body;
    const user = await User.findById(data._id);
    if (!user) {
      return res.status(404).json({ message: "User not found", success: false });
    }
    user.pending = false;
    if (!user.manageToken) {
      user.manageToken = generateToken();
    }
    if (!user.availabilityStatus) {
      user.availabilityStatus = "available";
    }
    await user.save();
    invalidateStatsCache();

    const profileLink = `${FRONTEND_URL}/team/${user.teamNumber}`;
    const manageLink = `${FRONTEND_URL}/manage/${user.manageToken}`;
    await sendResendEmail({
      to: user.email,
      subject: `[CNC4FTC] ${user.teamName} #${user.teamNumber} is now live on the map!`,
      text: [
        `Hello ${user.teamName} #${user.teamNumber},`,
        "",
        "Your location has been approved and is now visible on the CNC4FTC map!",
        "",
        `Public Team Profile: ${profileLink}`,
        `Private Availability Manage Link (keep this safe — no account needed): ${manageLink}`,
      ].join("\n"),
    });

    res.json({
      message: "Request accepted",
      success: true,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Failed to accept request", success: false });
  }
});

app.post("/request-decline", async (req, res) => {
  try {
    const data = req.body;
    await User.findByIdAndDelete(data._id);
    invalidateStatsCache();
    res.json({
      message: "Request rejected",
      success: true,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Failed to decline request", success: false });
  }
});

app.get("/users", async (req, res) => {
  try {
    const [users, reviewStats] = await Promise.all([
      User.find().select("-manageToken").lean(),
      Review.aggregate([
        {
          $group: {
            _id: "$providerId",
            averageRating: { $avg: "$rating" },
            reviewCount: { $sum: 1 },
          },
        },
      ]),
    ]);

    const statsByProvider = new Map(
      reviewStats.map((stat) => [
        String(stat._id),
        {
          averageRating: Math.round(stat.averageRating * 10) / 10,
          reviewCount: stat.reviewCount,
        },
      ])
    );

    const enrichedUsers = users.map((user) => {
      const stats = statsByProvider.get(String(user._id));
      return {
        ...serializePublicUser(user),
        averageRating: stats ? stats.averageRating : null,
        reviewCount: stats ? stats.reviewCount : 0,
      };
    });

    res.json(enrichedUsers);
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Failed to fetch users" });
  }
});

// --- Request System, Order Tracking & Verified Reviews ---

app.post("/requests", async (req, res) => {
  try {
    const {
      providerId,
      requesterTeamName,
      requesterTeamNumber,
      requesterEmail,
      requesterInsta = "",
      serviceType,
      description,
      filesLink = "",
    } = req.body || {};

    if (!providerId || !mongoose.isValidObjectId(providerId)) {
      return res.status(400).json({ message: "Invalid provider selected." });
    }

    const cleanTeamName = typeof requesterTeamName === "string" ? requesterTeamName.trim() : "";
    const parsedTeamNumber = Number(requesterTeamNumber);
    const cleanEmail = typeof requesterEmail === "string" ? requesterEmail.trim() : "";
    const cleanInsta = typeof requesterInsta === "string" ? requesterInsta.trim().replace(/^@/, "") : "";
    const cleanDescription = typeof description === "string" ? description.trim() : "";
    const cleanFilesLink = typeof filesLink === "string" ? filesLink.trim() : "";

    if (!cleanTeamName || !Number.isInteger(parsedTeamNumber) || parsedTeamNumber <= 0) {
      return res.status(400).json({ message: "Please enter a valid team name and team number." });
    }

    if (!isValidEmail(cleanEmail)) {
      return res.status(400).json({ message: "Please enter a valid contact email." });
    }

    if (!["CNC", "3D Print", "Both"].includes(serviceType)) {
      return res.status(400).json({ message: "Please choose a valid service type." });
    }

    if (!cleanDescription || cleanDescription.length > 1500) {
      return res.status(400).json({ message: "Please describe the parts you need (max 1500 characters)." });
    }

    if (cleanFilesLink && !isValidHttpUrl(cleanFilesLink)) {
      return res.status(400).json({ message: "Files link must start with http:// or https://." });
    }

    const provider = await User.findOne({ _id: providerId, pending: false }).lean();
    if (!provider) {
      return res.status(404).json({ message: "Provider not found or not yet approved." });
    }

    if (provider.availabilityStatus === "unavailable") {
      return res.status(400).json({
        message: "This team is currently unavailable for new part requests.",
      });
    }

    if (
      cleanEmail.toLowerCase() === provider.email.trim().toLowerCase() ||
      parsedTeamNumber === provider.teamNumber
    ) {
      return res.status(400).json({ message: "You cannot submit a part request to your own team." });
    }

    if (serviceType === "CNC" && !provider.CNC) {
      return res.status(400).json({ message: "This provider does not offer CNC machining." });
    }
    if (serviceType === "3D Print" && !provider._3DPrint) {
      return res.status(400).json({ message: "This provider does not offer 3D printing." });
    }
    if (serviceType === "Both" && (!provider.CNC || !provider._3DPrint)) {
      return res.status(400).json({ message: "This provider does not offer both services." });
    }

    const trackingCode = generateTrackingCode();
    const requesterToken = generateToken();
    const providerToken = generateToken();

    const newRequest = await PartRequest.create({
      trackingCode,
      providerId: provider._id,
      providerTeamName: provider.teamName,
      providerTeamNumber: provider.teamNumber,
      providerEmail: provider.email,
      providerInsta: provider.insta,
      requesterTeamName: cleanTeamName,
      requesterTeamNumber: parsedTeamNumber,
      requesterEmail: cleanEmail,
      requesterInsta: cleanInsta,
      serviceType,
      description: cleanDescription,
      filesLink: cleanFilesLink,
      status: "pending",
      statusHistory: [{ status: "pending", note: "Request submitted", at: new Date() }],
      requesterToken,
      providerToken,
    });

    invalidateStatsCache();

    const requesterLink = `${FRONTEND_URL}/order/${requesterToken}`;
    const providerLink = `${FRONTEND_URL}/order/${providerToken}`;

    const [providerEmailSent, requesterEmailSent] = await Promise.all([
      sendResendEmail({
        to: provider.email,
        replyTo: cleanEmail,
        subject: `[CNC4FTC] New ${serviceType} request ${trackingCode} from ${cleanTeamName} #${parsedTeamNumber}`,
        text: [
          `Hello ${provider.teamName} #${provider.teamNumber},`,
          "",
          `You have a new part request (${trackingCode}) from ${cleanTeamName} #${parsedTeamNumber}.`,
          `Service: ${serviceType}`,
          `Contact Email: ${cleanEmail}`,
          cleanInsta ? `Instagram: @${cleanInsta}` : null,
          `Details: ${cleanDescription}`,
          cleanFilesLink ? `CAD / Files: ${cleanFilesLink}` : null,
          "",
          `Manage this request (accept, update progress, or decline):`,
          providerLink,
        ]
          .filter(Boolean)
          .join("\n"),
      }),
      sendResendEmail({
        to: cleanEmail,
        replyTo: provider.email,
        subject: `[CNC4FTC] Request ${trackingCode} sent to ${provider.teamName} #${provider.teamNumber}`,
        text: [
          `Hello ${cleanTeamName} #${parsedTeamNumber},`,
          "",
          `Your ${serviceType} request (${trackingCode}) has been sent to ${provider.teamName} #${provider.teamNumber}.`,
          "",
          `Track your order status (and leave a verified review once completed) here:`,
          requesterLink,
          "",
          `Keep this link safe — no account is needed.`,
        ].join("\n"),
      }),
    ]);

    return res.status(201).json({
      success: true,
      trackingCode: newRequest.trackingCode,
      requesterToken,
      trackingPath: `/order/${requesterToken}`,
      emailsSent: {
        provider: providerEmailSent,
        requester: requesterEmailSent,
      },
    });
  } catch (err) {
    console.error("Failed to create part request:", err);
    return res.status(500).json({ message: "Failed to submit part request." });
  }
});

app.get("/requests/:token", async (req, res) => {
  try {
    const token = typeof req.params.token === "string" ? req.params.token.trim() : "";
    if (!token || token.length < 20) {
      return res.status(404).json({ message: "Order not found." });
    }

    const order = await PartRequest.findOne({
      $or: [{ requesterToken: token }, { providerToken: token }],
    }).lean();

    if (!order) {
      return res.status(404).json({ message: "Order not found." });
    }

    const role = order.providerToken === token ? "provider" : "requester";
    const review = order.reviewSubmitted
      ? await Review.findOne({ requestId: order._id }).lean()
      : null;

    return res.json({
      role,
      order: serializeOrder(order),
      allowedNextStatuses: role === "provider" ? ALLOWED_TRANSITIONS[order.status] || [] : [],
      review,
    });
  } catch (err) {
    console.error("Failed to load order:", err);
    return res.status(500).json({ message: "Failed to load order details." });
  }
});

app.patch("/requests/:token/status", async (req, res) => {
  try {
    const token = typeof req.params.token === "string" ? req.params.token.trim() : "";
    const { status, note = "" } = req.body || {};

    const order = await PartRequest.findOne({ providerToken: token });
    if (!order) {
      return res.status(403).json({ message: "Invalid provider link or unauthorized action." });
    }

    const allowed = ALLOWED_TRANSITIONS[order.status] || [];
    if (!allowed.includes(status)) {
      return res.status(400).json({
        message: `Cannot change status from "${order.status}" to "${status}".`,
      });
    }

    const cleanNote = typeof note === "string" ? note.trim().slice(0, 500) : "";

    order.status = status;
    if (cleanNote) {
      order.providerNote = cleanNote;
    }
    order.statusHistory.push({
      status,
      note: cleanNote,
      at: new Date(),
    });

    await order.save();
    invalidateStatsCache();

    const requesterLink = `${FRONTEND_URL}/order/${order.requesterToken}`;
    const statusLabel = STATUS_LABELS[status] || status;
    const reviewHint =
      status === "completed"
        ? "\nYour collaboration is complete! You can now leave a verified review using the link above."
        : "";

    await sendResendEmail({
      to: order.requesterEmail,
      replyTo: order.providerEmail,
      subject: `[CNC4FTC] Order ${order.trackingCode} is now ${statusLabel}`,
      text: [
        `Hello ${order.requesterTeamName} #${order.requesterTeamNumber},`,
        "",
        `${order.providerTeamName} #${order.providerTeamNumber} updated your request (${order.trackingCode}) to: ${statusLabel}.`,
        cleanNote ? `Note from provider: ${cleanNote}` : null,
        "",
        `View your order:`,
        requesterLink,
        reviewHint || null,
      ]
        .filter(Boolean)
        .join("\n"),
    });

    return res.json({
      success: true,
      role: "provider",
      order: serializeOrder(order),
      allowedNextStatuses: ALLOWED_TRANSITIONS[order.status] || [],
    });
  } catch (err) {
    console.error("Failed to update order status:", err);
    return res.status(500).json({ message: "Failed to update order status." });
  }
});

app.post("/requests/:token/review", async (req, res) => {
  try {
    const token = typeof req.params.token === "string" ? req.params.token.trim() : "";
    const { rating, comment = "" } = req.body || {};

    const order = await PartRequest.findOne({ requesterToken: token });
    if (!order) {
      return res.status(403).json({ message: "Only the requesting team can submit a review." });
    }

    if (order.status !== "completed") {
      return res.status(400).json({ message: "Reviews can only be submitted after an order is completed." });
    }

    if (order.reviewSubmitted) {
      return res.status(409).json({ message: "A verified review has already been submitted for this order." });
    }

    const parsedRating = Number(rating);
    if (!Number.isInteger(parsedRating) || parsedRating < 1 || parsedRating > 5) {
      return res.status(400).json({ message: "Rating must be a whole number between 1 and 5." });
    }

    const cleanComment = typeof comment === "string" ? comment.trim().slice(0, 500) : "";

    const review = await Review.create({
      requestId: order._id,
      providerId: order.providerId,
      requesterTeamName: order.requesterTeamName,
      requesterTeamNumber: order.requesterTeamNumber,
      rating: parsedRating,
      comment: cleanComment,
    });

    order.reviewSubmitted = true;
    await order.save();
    invalidateStatsCache();

    return res.status(201).json({
      success: true,
      review,
    });
  } catch (err) {
    if (err && err.code === 11000) {
      return res.status(409).json({ message: "A verified review has already been submitted for this order." });
    }
    console.error("Failed to submit review:", err);
    return res.status(500).json({ message: "Failed to submit review." });
  }
});

app.get("/providers/:providerId/reviews", async (req, res) => {
  try {
    const { providerId } = req.params;
    if (!mongoose.isValidObjectId(providerId)) {
      return res.status(400).json({ message: "Invalid provider ID." });
    }

    const reviews = await Review.find({ providerId })
      .sort({ createdAt: -1 })
      .select("requesterTeamName requesterTeamNumber rating comment createdAt")
      .lean();

    const reviewCount = reviews.length;
    const averageRating =
      reviewCount > 0
        ? Math.round((reviews.reduce((sum, r) => sum + r.rating, 0) / reviewCount) * 10) / 10
        : null;

    return res.json({
      averageRating,
      reviewCount,
      reviews,
    });
  } catch (err) {
    console.error("Failed to fetch provider reviews:", err);
    return res.status(500).json({ message: "Failed to fetch reviews." });
  }
});

// --- Impact Dashboard, Team Profile & Availability Status ---

app.get("/stats", async (req, res) => {
  try {
    const now = Date.now();
    if (statsCache.data && now < statsCache.expiresAt) {
      return res.json(statsCache.data);
    }

    const [
      activeProviders,
      availableProviders,
      cncProviders,
      print3dProviders,
      totalRequests,
      completedOrders,
      reviewAgg,
    ] = await Promise.all([
      User.countDocuments({ pending: false }),
      User.countDocuments({ pending: false, availabilityStatus: { $ne: "unavailable" } }),
      User.countDocuments({ pending: false, CNC: true }),
      User.countDocuments({ pending: false, _3DPrint: true }),
      PartRequest.countDocuments(),
      PartRequest.countDocuments({ status: "completed" }),
      Review.aggregate([
        {
          $group: {
            _id: null,
            averageRating: { $avg: "$rating" },
            totalReviews: { $sum: 1 },
          },
        },
      ]),
    ]);

    const reviewSummary = reviewAgg[0] || null;
    const data = {
      activeProviders,
      availableProviders,
      cncProviders,
      print3dProviders,
      totalRequests,
      completedOrders,
      totalReviews: reviewSummary ? reviewSummary.totalReviews : 0,
      averageRating: reviewSummary ? Math.round(reviewSummary.averageRating * 10) / 10 : null,
    };

    statsCache = { data, expiresAt: now + STATS_CACHE_TTL_MS };
    return res.json(data);
  } catch (err) {
    console.error("Failed to compute impact stats:", err);
    return res.status(500).json({ message: "Failed to fetch statistics." });
  }
});

app.get("/teams/:teamNumber", async (req, res) => {
  try {
    const parsedNum = Number(req.params.teamNumber);
    if (!Number.isInteger(parsedNum) || parsedNum <= 0) {
      return res.status(400).json({ message: "Invalid team number." });
    }

    const team = await User.findOne({ teamNumber: parsedNum, pending: false })
      .select("-manageToken")
      .lean();

    if (!team) {
      return res.status(404).json({ message: "Team profile not found." });
    }

    const [completedOrders, totalRequests, reviews] = await Promise.all([
      PartRequest.countDocuments({ providerId: team._id, status: "completed" }),
      PartRequest.countDocuments({ providerId: team._id }),
      Review.find({ providerId: team._id })
        .sort({ createdAt: -1 })
        .select("requesterTeamName requesterTeamNumber rating comment createdAt")
        .lean(),
    ]);

    const reviewCount = reviews.length;
    const averageRating =
      reviewCount > 0
        ? Math.round((reviews.reduce((sum, r) => sum + r.rating, 0) / reviewCount) * 10) / 10
        : null;

    return res.json({
      team: serializePublicUser(team),
      stats: {
        completedOrders,
        totalRequests,
        reviewCount,
        averageRating,
      },
      reviews,
    });
  } catch (err) {
    console.error("Failed to fetch team profile:", err);
    return res.status(500).json({ message: "Failed to load team profile." });
  }
});

app.post("/teams/:teamNumber/send-manage-link", async (req, res) => {
  try {
    const parsedNum = Number(req.params.teamNumber);
    const email = typeof req.body?.email === "string" ? req.body.email.trim() : "";

    if (!Number.isInteger(parsedNum) || parsedNum <= 0 || !isValidEmail(email)) {
      return res.status(400).json({ message: "Please enter a valid team email address." });
    }

    const team = await User.findOne({ teamNumber: parsedNum, pending: false });
    if (!team) {
      return res.status(404).json({ message: "Team not found." });
    }

    if (team.email.trim().toLowerCase() !== email.toLowerCase()) {
      return res.status(400).json({ message: "That email does not match this team's registered email." });
    }

    if (!team.manageToken) {
      team.manageToken = generateToken();
      await team.save();
    }

    const manageLink = `${FRONTEND_URL}/manage/${team.manageToken}`;
    const emailSent = await sendResendEmail({
      to: team.email,
      subject: `[CNC4FTC] Your Availability Manage Link for ${team.teamName} #${team.teamNumber}`,
      text: [
        `Hello ${team.teamName} #${team.teamNumber},`,
        "",
        "Use this private link to update your team's availability status on CNC4FTC (no account required):",
        manageLink,
      ].join("\n"),
    });

    return res.json({
      success: true,
      emailSent,
      message: emailSent
        ? "Your private manage link has been sent to your team's registered email."
        : "Email delivery is currently limited to verified domains; you can also ask the CNC4FTC admin for your manage link.",
    });
  } catch (err) {
    console.error("Failed to send manage link:", err);
    return res.status(500).json({ message: "Failed to process request." });
  }
});

app.get("/manage/:token", async (req, res) => {
  try {
    const token = typeof req.params.token === "string" ? req.params.token.trim() : "";
    if (!token || token.length < 20) {
      return res.status(404).json({ message: "Invalid manage link." });
    }

    const team = await User.findOne({ manageToken: token, pending: false }).lean();
    if (!team) {
      return res.status(404).json({ message: "Invalid manage link." });
    }

    return res.json({ team: serializePublicUser(team) });
  } catch (err) {
    console.error("Failed to load manage page:", err);
    return res.status(500).json({ message: "Failed to load team settings." });
  }
});

app.patch("/manage/:token/availability", async (req, res) => {
  try {
    const token = typeof req.params.token === "string" ? req.params.token.trim() : "";
    const { availabilityStatus, availabilityNote = "", materials } = req.body || {};

    if (!["available", "busy", "unavailable"].includes(availabilityStatus)) {
      return res.status(400).json({ message: "Invalid availability status." });
    }

    const team = await User.findOne({ manageToken: token, pending: false });
    if (!team) {
      return res.status(403).json({ message: "Invalid manage link." });
    }

    team.availabilityStatus = availabilityStatus;
    team.availabilityNote = typeof availabilityNote === "string" ? availabilityNote.trim().slice(0, 200) : "";
    if (materials !== undefined) {
      team.materials = sanitizeMaterials(materials);
    }
    await team.save();
    invalidateStatsCache();

    return res.json({
      success: true,
      team: serializePublicUser(team),
    });
  } catch (err) {
    console.error("Failed to update availability:", err);
    return res.status(500).json({ message: "Failed to update availability." });
  }
});

app.post("/admin/providers", async (req, res) => {
  try {
    if (req.body?.password !== process.env.ADMIN_PASSWORD) {
      return res.status(403).json({ message: "Unauthorized" });
    }

    const providers = await User.find({ pending: false }).sort({ teamNumber: 1 });
    for (const p of providers) {
      if (!p.manageToken) {
        p.manageToken = generateToken();
        if (!p.availabilityStatus) p.availabilityStatus = "available";
        await p.save();
      }
    }

    return res.json({
      providers: providers.map((p) => ({
        _id: p._id,
        teamName: p.teamName,
        teamNumber: p.teamNumber,
        email: p.email,
        availabilityStatus: p.availabilityStatus || "available",
        availabilityNote: p.availabilityNote || "",
        materials: Array.isArray(p.materials) ? p.materials : [],
        verified: Boolean(p.verified),
        manageToken: p.manageToken,
      })),
    });
  } catch (err) {
    console.error("Failed to fetch admin providers:", err);
    return res.status(500).json({ message: "Failed to load providers." });
  }
});

app.patch("/admin/providers/:id/availability", async (req, res) => {
  try {
    if (req.body?.password !== process.env.ADMIN_PASSWORD) {
      return res.status(403).json({ message: "Unauthorized" });
    }

    const { id } = req.params;
    const { availabilityStatus, availabilityNote } = req.body || {};

    if (!mongoose.isValidObjectId(id) || !["available", "busy", "unavailable"].includes(availabilityStatus)) {
      return res.status(400).json({ message: "Invalid provider or status." });
    }

    const update = { availabilityStatus };
    if (typeof availabilityNote === "string") {
      update.availabilityNote = availabilityNote.trim().slice(0, 200);
    }

    const updated = await User.findByIdAndUpdate(id, update, { new: true });
    if (!updated) {
      return res.status(404).json({ message: "Provider not found." });
    }

    invalidateStatsCache();
    return res.json({
      success: true,
      provider: {
        _id: updated._id,
        teamName: updated.teamName,
        teamNumber: updated.teamNumber,
        availabilityStatus: updated.availabilityStatus,
        availabilityNote: updated.availabilityNote || "",
        verified: Boolean(updated.verified),
        manageToken: updated.manageToken,
      },
    });
  } catch (err) {
    console.error("Failed admin availability update:", err);
    return res.status(500).json({ message: "Failed to update provider availability." });
  }
});

app.patch("/admin/providers/:id/verified", async (req, res) => {
  try {
    if (req.body?.password !== process.env.ADMIN_PASSWORD) {
      return res.status(403).json({ message: "Unauthorized" });
    }

    const { id } = req.params;
    if (!mongoose.isValidObjectId(id) || typeof req.body?.verified !== "boolean") {
      return res.status(400).json({ message: "Invalid provider or verified value." });
    }

    const updated = await User.findByIdAndUpdate(
      id,
      { verified: req.body.verified },
      { new: true }
    );
    if (!updated) {
      return res.status(404).json({ message: "Provider not found." });
    }

    invalidateStatsCache();
    return res.json({
      success: true,
      provider: {
        _id: updated._id,
        teamName: updated.teamName,
        teamNumber: updated.teamNumber,
        verified: Boolean(updated.verified),
      },
    });
  } catch (err) {
    console.error("Failed admin verified update:", err);
    return res.status(500).json({ message: "Failed to update verified badge." });
  }
});

app.get("/", (req, res) => {
  res.send("Server is running");
});

const PORT = process.env.PORT || 5001;
app.listen(PORT, () => console.log(`Server running on port ${PORT}`));
