import { prisma } from '../src/config/prisma.js';
import { env } from '../src/config/env.js';
import bcrypt from 'bcrypt';
import { randomBytes } from 'node:crypto';

const permissions = [
  ['dashboard.read', 'View role dashboard'], ['leads.read', 'View permitted leads'], ['leads.manage', 'Manage leads and follow-ups'],
  ['students.read', 'View permitted student records'], ['students.manage', 'Manage student records'], ['admissions.manage', 'Manage admissions'],
  ['courses.manage', 'Manage courses and modules'], ['finance.read', 'View financial records'], ['finance.manage', 'Record and manage payments'],
  ['batches.manage', 'Manage batches and allocation'], ['attendance.manage', 'Manage attendance for assigned batches'],
  ['assignments.manage', 'Manage assignments and submissions'], ['placements.manage', 'Manage jobs and placement records'],
  ['reports.read', 'View reports'], ['users.manage', 'Manage internal users, roles, and permissions'], ['settings.manage', 'Manage system settings'],
];

const roles = {
  'Super Admin': permissions.map(([key]) => key),
  Admin: permissions.map(([key]) => key),
  Counselor: ['dashboard.read', 'leads.read', 'leads.manage', 'students.read', 'admissions.manage', 'reports.read'],
  'Accounts Staff': ['dashboard.read', 'students.read', 'finance.read', 'finance.manage', 'reports.read'],
  Trainer: ['dashboard.read', 'students.read', 'attendance.manage', 'assignments.manage'],
  'Placement Officer': ['dashboard.read', 'students.read', 'placements.manage', 'reports.read'],
  Student: ['dashboard.read'],
};

const courses = [
  ['python-full-stack-development', 'Python Full Stack Development', 'Build web applications across the stack with Python, databases, APIs, and frontend tools.'],
  ['java-full-stack-development', 'Java Full Stack Development', 'Learn Java application development with backend services, databases, and modern frontend foundations.'],
  ['data-science-ai-ml', 'Data Science & AI / ML', 'Explore data analysis, machine learning concepts, and practical AI workflows.'],
  ['aws-devops-engineering', 'AWS & DevOps Engineering', 'Learn cloud infrastructure, deployment practices, automation, and DevOps foundations.'],
  ['software-testing-qa-automation', 'Software Testing (QA & Automation)', 'Build quality assurance skills across test design, automation, and software delivery.'],
  ['web-development-mern-stack', 'Web Development (MERN Stack)', 'Create full-stack web applications using JavaScript and the MERN ecosystem.'],
  ['cyber-security-ethical-hacking', 'Cyber Security & Ethical Hacking', 'Study security fundamentals, defensive practices, and authorized testing concepts.'],
  ['ui-ux-design-frontend', 'UI/UX Design & Frontend', 'Develop user-centered design skills and implement responsive frontend interfaces.'],
];

const publicSettings = {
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

try {
  for (const [key, description] of permissions) {
    await prisma.permission.upsert({ where: { key }, update: { description }, create: { key, description } });
  }
  for (const [name, keys] of Object.entries(roles)) {
    const role = await prisma.role.upsert({ where: { name }, update: {}, create: { name, description: `${name} access role`, isSystem: true } });
    await prisma.rolePermission.deleteMany({ where: { roleId: role.id } });
    const records = await prisma.permission.findMany({ where: { key: { in: keys } }, select: { id: true } });
    if (records.length) await prisma.rolePermission.createMany({ data: records.map(({ id }) => ({ roleId: role.id, permissionId: id })) });
  }
  for (const [slug, name, description] of courses) {
    await prisma.course.upsert({ where: { slug }, update: { name, description }, create: { slug, name, description, fees: null, level: null, duration: null } });
  }
  const bootstrapAccounts = [
    { roleName: 'Admin', email: process.env.BOOTSTRAP_ADMIN_EMAIL, password: process.env.BOOTSTRAP_ADMIN_PASSWORD, firstName: 'System', lastName: 'Admin' },
    { roleName: 'Trainer', email: process.env.BOOTSTRAP_TRAINER_EMAIL, password: process.env.BOOTSTRAP_TRAINER_PASSWORD, firstName: 'Trainer', lastName: 'Account' },
  ];
  for (const account of bootstrapAccounts) {
    if (!account.email && !account.password) continue;
    const developmentAdmin = account.roleName === 'Admin' && env.nodeEnv === 'development' && env.allowInsecureDevAdmin;
    const developmentTrainer = account.roleName === 'Trainer' && env.nodeEnv === 'development';
    const minimumPasswordLength = developmentAdmin ? 6 : developmentTrainer ? 8 : 12;
    if (!account.email || !account.password || account.password.length < minimumPasswordLength) throw new Error(`${account.roleName} bootstrap requires an email and a password of at least ${minimumPasswordLength} characters.`);
    const role = await prisma.role.findUniqueOrThrow({ where: { name: account.roleName } });
    const email = account.email.trim().toLowerCase();
    const passwordHash = await bcrypt.hash(account.password, 12);
    const user = await prisma.user.upsert({ where: { email }, update: { passwordHash, firstName: account.firstName, lastName: account.lastName, roleId: role.id, isActive: true }, create: { email, passwordHash, firstName: account.firstName, lastName: account.lastName, roleId: role.id } });
    if (account.roleName === 'Trainer') await prisma.trainer.upsert({ where: { userId: user.id }, update: { fullName: 'Trainer Account', email }, create: { userId: user.id, fullName: 'Trainer Account', email } });
    if (account.roleName === 'Admin') console.log('Bootstrap admin account ready.');
  }
  await prisma.systemSetting.upsert({ where: { key: 'publicSite' }, update: { value: publicSettings }, create: { key: 'publicSite', value: publicSettings } });
  console.log(`Seeded ${Object.keys(roles).length} roles, ${permissions.length} permissions, and ${courses.length} courses.`);
} finally {
  await prisma.$disconnect();
}
