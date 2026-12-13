import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import cookieParser from 'cookie-parser';
import rateLimit from 'express-rate-limit';
import { createHash, randomBytes } from 'node:crypto';
import bcrypt from 'bcrypt';
import jwt from 'jsonwebtoken';
import nodemailer from 'nodemailer';
import { z } from 'zod';
import { prisma } from './config/prisma.js';
import { env } from './config/env.js';

export const app = express();
app.disable('x-powered-by');
app.use(helmet());
app.use(cors({ origin: env.frontendOrigin, credentials: true }));
app.use(express.json({ limit: '1mb' }));
app.use(cookieParser());
app.use(rateLimit({ windowMs: 15 * 60 * 1000, limit: 300, standardHeaders: 'draft-8', legacyHeaders: false }));

app.get('/', (_req, res) => res.json({ success: true, data: { service: 'Trasan API', health: '/api/health', note: 'Open the Vite frontend at http://localhost:5173.' } }));
app.get('/api/health', async (_req, res) => {
  try {
    await prisma.$queryRaw`SELECT 1`;
    res.json({ success: true, data: { status: 'ok', database: 'connected' } });
  } catch (error) {
    console.error('API health check failed:', error.code || error.name || 'UnknownError');
    const message = error.code === 'P1000'
      ? 'PostgreSQL rejected DATABASE_URL credentials. Update backend/.env with the correct local role password, then restart the backend.'
      : error.code === 'P1017'
        ? 'PostgreSQL closed the connection. Confirm the PostgreSQL service is stable and verify backend/.env DATABASE_URL.'
        : 'PostgreSQL is unavailable. Confirm the PostgreSQL service is running and verify backend/.env DATABASE_URL.';
    res.status(503).json({ success: false, error: { message } });
  }
});

const loginSchema = z.object({ email: z.string().trim().email().max(254), password: z.string().min(1) });
const signupSchema = z.object({ name: z.string().trim().min(2).max(100), email: z.string().trim().email().max(254), mobile: z.string().trim().regex(/^\+?[0-9 ()-]{10,16}$/), password: z.string().min(8), confirmPassword: z.string().min(8) }).refine((data) => data.password === data.confirmPassword, { path: ['confirmPassword'], message: 'Passwords do not match' });
const forgotPasswordSchema = z.object({ email: z.string().trim().email().max(254) });
const resetPasswordSchema = z.object({ token: z.string().min(20).max(200), password: z.string().min(8).max(128) });
const passwordResetLimiter = rateLimit({ windowMs: 60 * 60 * 1000, limit: 5, standardHeaders: 'draft-8', legacyHeaders: false, message: { success: false, error: { message: 'Too many password reset attempts. Try again later.' } } });
const mailer = env.smtpHost && env.smtpPort && env.smtpUser && env.smtpPassword && env.smtpFrom
  ? nodemailer.createTransport({ host: env.smtpHost, port: env.smtpPort, secure: env.smtpSecure, auth: { user: env.smtpUser, pass: env.smtpPassword } })
  : null;

app.post('/api/auth/forgot-password', passwordResetLimiter, async (req, res, next) => {
  const input = forgotPasswordSchema.safeParse(req.body);
  if (!input.success) return res.status(400).json({ success: false, error: { message: 'Enter a valid email address.' } });
  try {
    const email = input.data.email.toLowerCase();
    const user = await prisma.user.findUnique({ where: { email }, select: { id: true, email: true, isActive: true } });
    if (user?.isActive && (mailer || env.nodeEnv === 'development')) {
      const token = randomBytes(32).toString('base64url');
      const tokenHash = createHash('sha256').update(token).digest('hex');
      const expiresAt = new Date(Date.now() + 60 * 60 * 1000);
      await prisma.$transaction(async (tx) => {
        await tx.passwordResetToken.deleteMany({ where: { userId: user.id } });
        await tx.passwordResetToken.create({ data: { userId: user.id, tokenHash, expiresAt } });
      });
      const resetUrl = new URL('/reset-password', env.frontendOrigin);
      resetUrl.searchParams.set('token', token);
      if (mailer) {
        await mailer.sendMail({
          from: env.smtpFrom,
          to: user.email,
          subject: 'Reset your Trasan password',
          text: `Use this link to reset your Trasan password. It expires in one hour: ${resetUrl}`,
          html: `<p>We received a request to reset your Trasan password.</p><p><a href="${resetUrl}">Reset password</a></p><p>This link expires in one hour. If you did not request this, you can ignore this email.</p>`,
        });
      } else if (env.nodeEnv === 'development') {
        console.info(`Development password reset link for ${user.email}: ${resetUrl}`);
      }
    }
    const message = mailer
      ? 'If an active account exists for that email, a password reset link has been sent.'
      : env.nodeEnv === 'development'
        ? 'If an active account exists, a reset link was created. Check the backend terminal (development only).'
        : 'If an active account exists for that email, a password reset link has been sent.';
    res.json({ success: true, data: { message } });
  } catch (error) { next(error); }
});

app.post('/api/auth/reset-password', passwordResetLimiter, async (req, res, next) => {
  const input = resetPasswordSchema.safeParse(req.body);
  if (!input.success) return res.status(400).json({ success: false, error: { message: 'Use a valid reset link and a password with at least 8 characters.' } });
  try {
    const tokenHash = createHash('sha256').update(input.data.token).digest('hex');
    const reset = await prisma.passwordResetToken.findUnique({ where: { tokenHash }, select: { id: true, userId: true } });
    if (!reset) return res.status(400).json({ success: false, error: { message: 'This password reset link is invalid or expired.' } });
    const now = new Date();
    const passwordHash = await bcrypt.hash(input.data.password, 12);
    const completed = await prisma.$transaction(async (tx) => {
      const claimed = await tx.passwordResetToken.updateMany({ where: { id: reset.id, usedAt: null, expiresAt: { gt: now } }, data: { usedAt: now } });
      if (claimed.count !== 1) return false;
      await tx.user.update({ where: { id: reset.userId }, data: { passwordHash } });
      await tx.passwordResetToken.deleteMany({ where: { userId: reset.userId, id: { not: reset.id } } });
      return true;
    });
    if (!completed) return res.status(400).json({ success: false, error: { message: 'This password reset link is invalid or expired.' } });
    res.json({ success: true, data: { message: 'Password updated. You can now sign in.' } });
  } catch (error) { next(error); }
});

app.post('/api/auth/login', async (req, res, next) => {
  const input = loginSchema.safeParse(req.body);
  if (!input.success) return res.status(400).json({ success: false, error: { message: 'Enter a valid email and password.' } });
  try {
    const user = await prisma.user.findUnique({ where: { email: input.data.email.toLowerCase() }, include: { role: true } });
    if (!user?.isActive || !(await bcrypt.compare(input.data.password, user.passwordHash))) return res.status(401).json({ success: false, error: { message: 'Invalid email or password.' } });
    await prisma.user.update({ where: { id: user.id }, data: { lastLoginAt: new Date() } });
    const token = jwt.sign({ sub: user.id }, env.jwtSecret, { expiresIn: '8h' });
    res.json({ success: true, data: { token, role: user.role.name, name: `${user.firstName} ${user.lastName}` } });
  } catch (error) { next(error); }
});

app.post('/api/auth/signup', async (req, res, next) => {
  const input = signupSchema.safeParse(req.body);
  if (!input.success) return res.status(400).json({ success: false, error: { message: input.error.issues[0]?.message || 'Check the signup details.' } });
  try {
    const email = input.data.email.toLowerCase();
    if (await prisma.user.findUnique({ where: { email }, select: { id: true } })) return res.status(409).json({ success: false, error: { message: 'An account with that email already exists.' } });
    const role = await prisma.role.findUnique({ where: { name: 'Student' } });
    if (!role) return res.status(503).json({ success: false, error: { message: 'Student registration is unavailable.' } });
    const [firstName, ...last] = input.data.name.split(/\s+/);
    const user = await prisma.$transaction(async (tx) => {
      const created = await tx.user.create({ data: { email, passwordHash: await bcrypt.hash(input.data.password, 12), firstName, lastName: last.join(' '), roleId: role.id } });
      await tx.student.create({ data: { userId: created.id, studentNumber: `STU-${randomBytes(5).toString('hex').toUpperCase()}`, fullName: input.data.name, mobile: input.data.mobile, email, status: 'REGISTERED' } });
      return created;
    });
    res.status(201).json({ success: true, data: { id: user.id, message: 'Registration complete. Please sign in.' } });
  } catch (error) { next(error); }
});

async function authenticate(req, res, next) {
  try {
    const token = req.headers.authorization?.match(/^Bearer (.+)$/i)?.[1];
    if (!token) return res.status(401).json({ success: false, error: { message: 'Sign in required.' } });
    const claims = jwt.verify(token, env.jwtSecret);
    const user = await prisma.user.findUnique({ where: { id: claims.sub }, include: { role: true } });
    if (!user?.isActive) return res.status(401).json({ success: false, error: { message: 'Sign in required.' } });
    req.user = user; next();
  } catch { res.status(401).json({ success: false, error: { message: 'Invalid or expired session.' } }); }
}
function allowRole(role) { return (req, res, next) => req.user?.role.name === role ? next() : res.status(403).json({ success: false, error: { message: 'You do not have access to this area.' } }); }
const trainerSessionSchema = z.object({
  batchId: z.string().min(1),
  title: z.string().trim().min(2).max(120),
  startsAt: z.string().datetime(),
  durationMinutes: z.coerce.number().int().min(15).max(360),
  recurrence: z.enum(['NONE', 'DAILY', 'WEEKLY']),
  meetingUrl: z.union([z.string().url(), z.literal('')]).optional(),
});
const trainerSessionStatusSchema = z.object({ status: z.enum(['SCHEDULED', 'PAUSED', 'CANCELLED']) });

app.get('/api/admin/trainers', authenticate, allowRole('Admin'), async (req, res, next) => {
  const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
  const pageSize = Math.min(100, Math.max(1, Number.parseInt(req.query.pageSize, 10) || 20));
  const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';
  const where = search ? { OR: [
    { fullName: { contains: search, mode: 'insensitive' } },
    { email: { contains: search, mode: 'insensitive' } },
    { mobile: { contains: search, mode: 'insensitive' } },
  ] } : {};
  try {
    const [trainers, total] = await Promise.all([
      prisma.trainer.findMany({ where, include: { user: { select: { email: true, isActive: true } } }, orderBy: { createdAt: 'desc' }, skip: (page - 1) * pageSize, take: pageSize }),
      prisma.trainer.count({ where }),
    ]);
    res.json({ success: true, data: {
      items: trainers.map((trainer) => ({ id: trainer.id, fullName: trainer.fullName, email: trainer.email || trainer.user?.email || '', phone: trainer.mobile || '', joinedAt: trainer.createdAt, isActive: Boolean(trainer.user?.isActive) })),
      total, page, pageSize, pages: Math.max(1, Math.ceil(total / pageSize)),
    } });
  } catch (error) { next(error); }
});

app.patch('/api/admin/trainers/:id/status', authenticate, allowRole('Admin'), async (req, res, next) => {
  if (typeof req.body?.isActive !== 'boolean') return res.status(400).json({ success: false, error: { message: 'Choose whether this trainer account should be active.' } });
  try {
    const trainer = await prisma.trainer.findUnique({ where: { id: req.params.id }, select: { userId: true } });
    if (!trainer?.userId) return res.status(404).json({ success: false, error: { message: 'Trainer account not found.' } });
    await prisma.user.update({ where: { id: trainer.userId }, data: { isActive: req.body.isActive } });
    res.json({ success: true, data: { isActive: req.body.isActive } });
  } catch (error) { next(error); }
});

app.delete('/api/admin/trainers/:id', authenticate, allowRole('Admin'), async (req, res, next) => {
  try {
    const trainer = await prisma.trainer.findUnique({ where: { id: req.params.id }, select: { userId: true } });
    if (!trainer?.userId) return res.status(404).json({ success: false, error: { message: 'Trainer account not found.' } });
    await prisma.user.update({ where: { id: trainer.userId }, data: { isActive: false } });
    res.json({ success: true, data: { deactivated: true } });
  } catch (error) { next(error); }
});

app.get('/api/trainer/sessions', authenticate, allowRole('Trainer'), async (req, res, next) => {
  try {
    const trainer = await prisma.trainer.findUnique({ where: { userId: req.user.id }, select: { id: true } });
    if (!trainer) return res.status(404).json({ success: false, error: { message: 'Trainer profile not found.' } });
    const sessions = await prisma.trainerSession.findMany({ where: { trainerId: trainer.id }, include: { batch: { select: { id: true, name: true, course: { select: { name: true } } } } }, orderBy: { startsAt: 'asc' } });
    res.json({ success: true, data: sessions });
  } catch (error) { next(error); }
});

app.post('/api/trainer/sessions', authenticate, allowRole('Trainer'), async (req, res, next) => {
  const input = trainerSessionSchema.safeParse(req.body);
  if (!input.success) return res.status(400).json({ success: false, error: { message: input.error.issues[0]?.message || 'Check the session details.' } });
  try {
    const trainer = await prisma.trainer.findUnique({ where: { userId: req.user.id }, select: { id: true } });
    if (!trainer) return res.status(404).json({ success: false, error: { message: 'Trainer profile not found.' } });
    const assignment = await prisma.trainerBatch.findUnique({ where: { trainerId_batchId: { trainerId: trainer.id, batchId: input.data.batchId } }, select: { batchId: true } });
    if (!assignment) return res.status(403).json({ success: false, error: { message: 'You can only schedule classes for your assigned batches.' } });
    const session = await prisma.trainerSession.create({ data: { trainerId: trainer.id, batchId: input.data.batchId, title: input.data.title, startsAt: new Date(input.data.startsAt), durationMinutes: input.data.durationMinutes, recurrence: input.data.recurrence, meetingUrl: input.data.meetingUrl || null }, include: { batch: { select: { id: true, name: true, course: { select: { name: true } } } } } });
    res.status(201).json({ success: true, data: session });
  } catch (error) { next(error); }
});

app.patch('/api/trainer/sessions/:id', authenticate, allowRole('Trainer'), async (req, res, next) => {
  const input = trainerSessionStatusSchema.safeParse(req.body);
  if (!input.success) return res.status(400).json({ success: false, error: { message: 'Choose a valid session status.' } });
  try {
    const trainer = await prisma.trainer.findUnique({ where: { userId: req.user.id }, select: { id: true } });
    if (!trainer) return res.status(404).json({ success: false, error: { message: 'Trainer profile not found.' } });
    const result = await prisma.trainerSession.updateMany({ where: { id: req.params.id, trainerId: trainer.id }, data: { status: input.data.status } });
    if (!result.count) return res.status(404).json({ success: false, error: { message: 'Session not found.' } });
    res.json({ success: true, data: { status: input.data.status } });
  } catch (error) { next(error); }
});

app.get('/api/trainer/resources', authenticate, allowRole('Trainer'), async (req, res, next) => {
  try {
    const trainer = await prisma.trainer.findUnique({ where: { userId: req.user.id }, select: { id: true } });
    if (!trainer) return res.status(404).json({ success: false, error: { message: 'Trainer profile not found.' } });
    const assigned = await prisma.trainerBatch.findMany({ where: { trainerId: trainer.id }, select: { batchId: true, batch: { select: { name: true, courseId: true, course: { select: { name: true } } } } } });
    const batchIds = assigned.map((item) => item.batchId);
    const courseIds = [...new Set(assigned.map((item) => item.batch.courseId))];
    if (!batchIds.length) return res.json({ success: true, data: { materials: [], assignments: [], attendance: [] } });
    const [materials, assignments, attendanceGroups] = await Promise.all([
      prisma.studyMaterial.findMany({ where: { isApproved: true, OR: [{ batchId: { in: batchIds } }, { batchId: null, courseId: { in: courseIds } }] }, include: { course: { select: { name: true } }, batch: { select: { name: true } } }, orderBy: { createdAt: 'desc' }, take: 100 }),
      prisma.assignment.findMany({ where: { batchId: { in: batchIds }, status: { not: 'DRAFT' } }, include: { batch: { select: { name: true, course: { select: { name: true } } } }, _count: { select: { submissions: true } } }, orderBy: { dueAt: 'asc' }, take: 100 }),
      prisma.attendance.groupBy({ by: ['batchId', 'status'], where: { batchId: { in: batchIds } }, _count: { _all: true } }),
    ]);
    const attendance = assigned.map((item) => {
      const count = (status) => attendanceGroups.find((group) => group.batchId === item.batchId && group.status === status)?._count._all || 0;
      return { batchId: item.batchId, batchName: item.batch.name, course: item.batch.course.name, present: count('PRESENT'), absent: count('ABSENT'), late: count('LATE') };
    });
    res.json({ success: true, data: { materials, assignments: assignments.map((item) => ({ ...item, submissions: item._count.submissions })), attendance } });
  } catch (error) { next(error); }
});
app.get('/api/admin/dashboard', authenticate, allowRole('Admin'), async (_req, res, next) => {
  try { const [students, courses, batches, leads] = await Promise.all([prisma.student.count(), prisma.course.count({ where: { status: true } }), prisma.batch.count(), prisma.lead.count()]); res.json({ success: true, data: { students, courses, batches, leads } }); } catch (error) { next(error); }
});
app.get('/api/dashboard', authenticate, async (req, res, next) => {
  try {
    const role = req.user.role.name;
    if (role === 'Admin') {
      const [students, courses, batches, leads] = await Promise.all([prisma.student.count(), prisma.course.count({ where: { status: true } }), prisma.batch.count(), prisma.lead.count()]);
      return res.json({ success: true, data: { role, metrics: { students, courses, batches, leads } } });
    }
    if (role === 'Trainer') {
      const trainer = await prisma.trainer.findUnique({ where: { userId: req.user.id }, include: { batches: { include: { batch: { include: { course: true, _count: { select: { students: true } } } } } } } });
      return res.json({ success: true, data: { role, batches: trainer?.batches.map(({ batch }) => ({ id: batch.id, name: batch.name, course: batch.course.name, students: batch._count.students })) || [] } });
    }
    if (role === 'Student') {
      const student = await prisma.student.findUnique({ where: { userId: req.user.id }, include: { batchMemberships: { include: { batch: { include: { course: true } } } } } });
      return res.json({ success: true, data: { role, student: student ? { name: student.fullName, status: student.status, batches: student.batchMemberships.map(({ batch }) => ({ id: batch.id, name: batch.name, course: batch.course.name })) } : null } });
    }
    if (role === 'Counselor') {
      const where = { archivedAt: null, assignedCounselorId: req.user.id };
      const [totalLeads, newLeads, pendingFollowUps, admissions] = await Promise.all([
        prisma.lead.count({ where }),
        prisma.lead.count({ where: { ...where, status: 'NEW_ENQUIRY' } }),
        prisma.followUp.count({ where: { counselorId: req.user.id, status: 'PENDING' } }),
        prisma.admission.count({ where: { counselorId: req.user.id } }),
      ]);
      return res.json({ success: true, data: { role, metrics: { totalLeads, newLeads, pendingFollowUps, admissions } } });
    }
    if (role === 'Accounts Staff') {
      const [payments, pendingInstallments, overdueInstallments] = await Promise.all([
        prisma.payment.aggregate({ where: { status: 'PAID' }, _sum: { amount: true }, _count: true }),
        prisma.paymentInstallment.count({ where: { status: { in: ['PENDING', 'PARTIALLY_PAID'] } } }),
        prisma.paymentInstallment.count({ where: { status: 'OVERDUE' } }),
      ]);
      return res.json({ success: true, data: { role, metrics: { collectedAmount: Number(payments._sum.amount || 0), recordedPayments: payments._count, pendingInstallments, overdueInstallments } } });
    }
    if (role === 'Placement Officer') {
      const [openJobs, applications, placedStudents, pendingPlacements] = await Promise.all([
        prisma.jobOpening.count({ where: { status: 'OPEN' } }),
        prisma.jobApplication.count(),
        prisma.placement.count({ where: { status: 'PLACED' } }),
        prisma.placement.count({ where: { status: 'IN_PROGRESS' } }),
      ]);
      return res.json({ success: true, data: { role, metrics: { openJobs, applications, placedStudents, pendingPlacements } } });
    }
    return res.status(403).json({ success: false, error: { message: 'No dashboard is available for this role.' } });
  } catch (error) { next(error); }
});

const defaultPublicSettings = {
  brandName: 'Trasan IT Solutions',
  tagline: 'START YOUR IT CAREER WITH CONFIDENCE',
  secondaryTagline: 'Code · Learn · Build · Grow',
  mission: 'Learn in-demand skills, work on real projects, and get placement guidance for opportunities in top IT companies.',
  vision: 'Learn Today... Lead Tomorrow...',
  phones: ['9066660360', '+91 7892-511055', '+91 80-72926771'],
  social: '/trasanit',
  address: '',
  joinMessage: 'JOIN NOW FOR 2026 BATCHES',
  partnerMessage: 'Your Trusted IT Learning Partner',
  highlights: ['Skills', 'Projects', 'Placement', 'Career Growth'],
  features: ['Expert Trainers', 'Placement Support', 'Live Online Classes', 'Industry Oriented Curriculum'],
  socialNetworks: ['Facebook', 'YouTube', 'LinkedIn'],
};

app.get('/api/settings/public', async (_req, res, next) => {
  try {
    const setting = await prisma.systemSetting.findUnique({ where: { key: 'publicSite' }, select: { value: true } });
    res.json({ success: true, data: { ...defaultPublicSettings, ...(setting?.value ?? {}) } });
  } catch (error) { next(error); }
});

app.get('/api/courses', async (_req, res, next) => {
  try {
    const courses = await prisma.course.findMany({ where: { status: true, archivedAt: null }, select: { id: true, slug: true, name: true, description: true, imageUrl: true, duration: true, fees: true, level: true, learningOutcomes: true, careerOpportunities: true }, orderBy: { name: 'asc' } });
    res.json({ success: true, data: courses });
  } catch (error) { next(error); }
});

const enquirySchema = z.object({
  name: z.string().trim().min(2).max(100),
  mobile: z.string().trim().regex(/^\+?[0-9 ()-]{10,16}$/),
  email: z.string().trim().email().max(254),
  courseId: z.string().min(1),
  qualification: z.string().trim().max(100).optional(),
  learningMode: z.enum(['CLASSROOM', 'ONLINE', 'HYBRID']),
  message: z.string().trim().max(1200).optional(),
});
const enquiryLimiter = rateLimit({ windowMs: 60 * 60 * 1000, limit: 8, standardHeaders: 'draft-8', legacyHeaders: false, message: { success: false, error: { message: 'Too many enquiries from this connection. Please try again later.' } } });

app.post('/api/leads', enquiryLimiter, async (req, res, next) => {
  const parsed = enquirySchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, error: { message: 'Please check the enquiry details and try again.' } });
  try {
    const input = parsed.data;
    const course = await prisma.course.findFirst({ where: { id: input.courseId, status: true, archivedAt: null }, select: { id: true } });
    if (!course) return res.status(400).json({ success: false, error: { message: 'That program is not currently available.' } });
    const referenceNumber = `TR-${Date.now().toString(36).toUpperCase()}-${randomBytes(3).toString('hex').toUpperCase()}`;
    const lead = await prisma.$transaction(async (tx) => {
      const created = await tx.lead.create({ data: { referenceNumber, studentName: input.name, mobile: input.mobile, email: input.email, qualification: input.qualification || null, learningMode: input.learningMode, source: 'website', courseId: course.id, notes: input.message || null } });
      await tx.contactMessage.create({ data: { studentName: input.name, mobile: input.mobile, email: input.email, courseId: course.id, qualification: input.qualification || null, learningMode: input.learningMode, message: input.message || null, leadId: created.id } });
      await tx.leadActivity.create({ data: { leadId: created.id, action: 'ENQUIRY_RECEIVED', details: { source: 'website' } } });
      return created;
    });
    res.status(201).json({ success: true, data: { referenceNumber: lead.referenceNumber } });
  } catch (error) { next(error); }
});

app.use((req, res) => res.status(404).json({ success: false, error: { message: `Route not found: ${req.method} ${req.path}` } }));
app.use((error, _req, res, _next) => {
  const databaseAuthenticationFailed = error.code === 'P1000';
  const databaseConnectionClosed = error.code === 'P1017';
  const databaseUnavailable = error.name?.startsWith('PrismaClient') || ['P1000', 'P1001', 'P1003', 'P1008', 'P1017', 'ECONNREFUSED', 'ETIMEDOUT'].includes(error.code) || ['ECONNREFUSED', 'ETIMEDOUT'].includes(error.cause?.code);
  const status = databaseUnavailable ? 503 : Number.isInteger(error.status) ? error.status : 500;
  if (status >= 500) console.error('API request failed:', error.code || error.name || 'UnknownError');
  const message = databaseAuthenticationFailed
    ? 'PostgreSQL rejected the configured credentials. Update DATABASE_URL in backend/.env to match the local PostgreSQL username and password, then restart the backend.'
    : databaseConnectionClosed
      ? 'PostgreSQL closed the connection. Confirm the database service is stable, then retry the request.'
      : databaseUnavailable
      ? 'PostgreSQL is unavailable. Start the database and verify DATABASE_URL in backend/.env, then apply migrations and run npm run db:seed.'
      : status === 500 ? 'Internal server error' : error.message;
  res.status(status).json({ success: false, error: { message } });
});
