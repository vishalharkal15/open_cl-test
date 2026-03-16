import express from "express";
import cors from "cors";
import jwt from "jsonwebtoken";
import bcrypt from "bcryptjs";
import { z } from "zod";
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
// ─── Database & App Setup ────────────────────────────────────────────────────
const DATABASE_URL = process.env.DATABASE_URL ??
    "postgresql://postgres:postgres@localhost:5432/touchbio";
const adapter = new PrismaPg({ connectionString: DATABASE_URL });
const app = express();
const prisma = new PrismaClient({ adapter });
const PORT = process.env.PORT || 4000;
const JWT_SECRET = process.env.JWT_SECRET || "dev-secret-change-me";
// FIX Bug 5: Restrict CORS to frontend origin only
const FRONTEND_ORIGIN = process.env.FRONTEND_ORIGIN || "http://localhost:5173";
app.use(cors({
    origin: FRONTEND_ORIGIN,
    credentials: true,
}));
app.use(express.json());
// ─── Zod Schemas (FIX Bug 7) ─────────────────────────────────────────────────
const registerSchema = z.object({
    email: z.email("Valid email is required"),
    password: z.string().min(6, "Password must be at least 6 characters"),
    username: z
        .string()
        .min(3, "Username must be at least 3 characters")
        .regex(/^[a-zA-Z0-9_]+$/, "Username can only contain letters, numbers and underscores"),
    displayName: z.string().min(1, "Display name is required").optional(),
});
const loginSchema = z.object({
    email: z.email("Valid email is required"),
    password: z.string().min(1, "Password is required"),
});
const updateProfileSchema = z.object({
    displayName: z.string().min(1).optional(),
    bio: z.string().optional(),
    avatarUrl: z.url("Must be a valid URL").optional().or(z.literal("")),
    theme: z.string().optional(),
});
const createLinkSchema = z.object({
    title: z.string().min(1, "Title is required"),
    url: z.url("Must be a valid URL"),
    isActive: z.boolean().optional(),
});
const updateLinkSchema = z.object({
    title: z.string().min(1).optional(),
    url: z.url("Must be a valid URL").optional(),
    isActive: z.boolean().optional(),
    position: z.number().int().optional(),
});
function signToken(userId) {
    return jwt.sign({ userId }, JWT_SECRET, { expiresIn: "7d" });
}
function authMiddleware(req, res, next) {
    const authHeader = req.headers.authorization;
    if (!authHeader?.startsWith("Bearer ")) {
        res.status(401).json({ error: "Unauthorized" });
        return;
    }
    const token = authHeader.slice("Bearer ".length);
    try {
        const decoded = jwt.verify(token, JWT_SECRET);
        req.userId = decoded.userId;
        next();
    }
    catch {
        res.status(401).json({ error: "Invalid or expired token" });
    }
}
// ─── Auth Routes ─────────────────────────────────────────────────────────────
app.post("/api/auth/register", async (req, res, next) => {
    try {
        const parsed = registerSchema.safeParse(req.body);
        if (!parsed.success) {
            res.status(400).json({ error: parsed.error.issues[0].message });
            return;
        }
        const { email, password, username, displayName } = parsed.data;
        const existingUser = await prisma.user.findUnique({ where: { email } });
        if (existingUser) {
            res.status(409).json({ error: "Email already in use" });
            return;
        }
        const existingProfile = await prisma.profile.findUnique({ where: { username } });
        if (existingProfile) {
            res.status(409).json({ error: "Username already in use" });
            return;
        }
        const passwordHash = await bcrypt.hash(password, 10);
        const user = await prisma.user.create({
            data: {
                email,
                passwordHash,
                profile: {
                    create: {
                        username,
                        displayName: displayName || username,
                    },
                },
            },
            include: { profile: true },
        });
        const token = signToken(user.id);
        res.json({
            token,
            user: {
                id: user.id,
                email: user.email,
                profile: user.profile,
            },
        });
    }
    catch (err) {
        next(err);
    }
});
app.post("/api/auth/login", async (req, res, next) => {
    try {
        const parsed = loginSchema.safeParse(req.body);
        if (!parsed.success) {
            res.status(400).json({ error: parsed.error.issues[0].message });
            return;
        }
        const { email, password } = parsed.data;
        const user = await prisma.user.findUnique({
            where: { email },
            include: { profile: true },
        });
        if (!user) {
            res.status(401).json({ error: "Invalid credentials" });
            return;
        }
        const valid = await bcrypt.compare(password, user.passwordHash);
        if (!valid) {
            res.status(401).json({ error: "Invalid credentials" });
            return;
        }
        const token = signToken(user.id);
        res.json({
            token,
            user: {
                id: user.id,
                email: user.email,
                profile: user.profile,
            },
        });
    }
    catch (err) {
        next(err);
    }
});
// ─── Profile Routes ───────────────────────────────────────────────────────────
app.get("/api/profile/:username", async (req, res, next) => {
    try {
        const username = req.params.username;
        const profile = await prisma.profile.findUnique({
            where: { username },
            include: {
                links: {
                    where: { isActive: true },
                    orderBy: { position: "asc" },
                },
            },
        });
        if (!profile) {
            res.status(404).json({ error: "Profile not found" });
            return;
        }
        res.json(profile);
    }
    catch (err) {
        next(err);
    }
});
app.put("/api/profile/update", authMiddleware, async (req, res, next) => {
    try {
        const userId = req.userId;
        const parsed = updateProfileSchema.safeParse(req.body);
        if (!parsed.success) {
            res.status(400).json({ error: parsed.error.issues[0].message });
            return;
        }
        const { displayName, bio, avatarUrl, theme } = parsed.data;
        const profile = await prisma.profile.findUnique({ where: { userId } });
        if (!profile) {
            res.status(404).json({ error: "Profile not found" });
            return;
        }
        const updated = await prisma.profile.update({
            where: { id: profile.id },
            data: { displayName, bio, avatarUrl, theme },
        });
        res.json(updated);
    }
    catch (err) {
        next(err);
    }
});
// ─── Links CRUD ───────────────────────────────────────────────────────────────
app.get("/api/links", authMiddleware, async (req, res, next) => {
    try {
        const userId = req.userId;
        const profile = await prisma.profile.findUnique({ where: { userId } });
        if (!profile) {
            res.status(404).json({ error: "Profile not found" });
            return;
        }
        const links = await prisma.link.findMany({
            where: { profileId: profile.id },
            orderBy: { position: "asc" },
        });
        res.json(links);
    }
    catch (err) {
        next(err);
    }
});
app.post("/api/links", authMiddleware, async (req, res, next) => {
    try {
        const userId = req.userId;
        const parsed = createLinkSchema.safeParse(req.body);
        if (!parsed.success) {
            res.status(400).json({ error: parsed.error.issues[0].message });
            return;
        }
        const { title, url, isActive } = parsed.data;
        const profile = await prisma.profile.findUnique({ where: { userId } });
        if (!profile) {
            res.status(404).json({ error: "Profile not found" });
            return;
        }
        const maxPos = await prisma.link.aggregate({
            where: { profileId: profile.id },
            _max: { position: true },
        });
        const link = await prisma.link.create({
            data: {
                profileId: profile.id,
                title,
                url,
                isActive: isActive ?? true,
                position: (maxPos._max.position ?? 0) + 1,
            },
        });
        res.status(201).json(link);
    }
    catch (err) {
        next(err);
    }
});
app.put("/api/links/:id", authMiddleware, async (req, res, next) => {
    try {
        const userId = req.userId;
        const id = req.params.id;
        const parsed = updateLinkSchema.safeParse(req.body);
        if (!parsed.success) {
            res.status(400).json({ error: parsed.error.issues[0].message });
            return;
        }
        const { title, url, isActive, position } = parsed.data;
        const profile = await prisma.profile.findUnique({ where: { userId } });
        if (!profile) {
            res.status(404).json({ error: "Profile not found" });
            return;
        }
        const link = await prisma.link.findUnique({ where: { id } });
        if (!link || link.profileId !== profile.id) {
            res.status(404).json({ error: "Link not found" });
            return;
        }
        const updated = await prisma.link.update({
            where: { id },
            data: { title, url, isActive, position },
        });
        res.json(updated);
    }
    catch (err) {
        next(err);
    }
});
app.delete("/api/links/:id", authMiddleware, async (req, res, next) => {
    try {
        const userId = req.userId;
        const id = req.params.id;
        const profile = await prisma.profile.findUnique({ where: { userId } });
        if (!profile) {
            res.status(404).json({ error: "Profile not found" });
            return;
        }
        const link = await prisma.link.findUnique({ where: { id } });
        if (!link || link.profileId !== profile.id) {
            res.status(404).json({ error: "Link not found" });
            return;
        }
        await prisma.link.delete({ where: { id } });
        res.status(204).send();
    }
    catch (err) {
        next(err);
    }
});
// ─── Analytics ───────────────────────────────────────────────────────────────
app.get("/api/analytics/:linkId", async (req, res, next) => {
    try {
        const linkId = req.params.linkId;
        const count = await prisma.linkClick.count({ where: { linkId } });
        res.json({ linkId, count });
    }
    catch (err) {
        next(err);
    }
});
app.post("/api/links/:id/click", async (req, res, next) => {
    try {
        const id = req.params.id;
        const userAgent = req.headers["user-agent"];
        const rawForwardedFor = req.headers["x-forwarded-for"];
        const forwardedFor = Array.isArray(rawForwardedFor)
            ? rawForwardedFor[0]
            : rawForwardedFor;
        const ipAddress = forwardedFor?.split(",")[0]?.trim() ||
            req.socket.remoteAddress ||
            null;
        const link = await prisma.link.findUnique({ where: { id } });
        if (!link) {
            res.status(404).json({ error: "Link not found" });
            return;
        }
        await prisma.linkClick.create({
            data: {
                linkId: id,
                ipAddress: ipAddress ?? null,
                userAgent: userAgent ?? null,
            },
        });
        res.status(204).send();
    }
    catch (err) {
        next(err);
    }
});
// ─── Global Error Handler (FIX Bug 6) ────────────────────────────────────────
app.use((err, req, res, _next) => {
    console.error(`[ERROR] ${req.method} ${req.path}:`, err.message);
    res.status(500).json({ error: "Internal server error" });
});
// ─── Start Server ─────────────────────────────────────────────────────────────
app.listen(PORT, () => {
    console.log(`TouchBio backend listening on port ${PORT}`);
    console.log(`CORS allowed origin: ${FRONTEND_ORIGIN}`);
});
//# sourceMappingURL=server.js.map