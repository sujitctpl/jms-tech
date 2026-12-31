import express from 'express';
import cors from 'cors';
import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import nodemailer from 'nodemailer';
import { pool, ensureDbInitialized } from './db.js';

const app = express();
const PORT = process.env.PORT || 5000;
const AUTH_SECRET = process.env.AUTH_SECRET || process.env.ADMIN_PASSWORD || 'jms-auth-secret-change-me';

function signAuthToken(payload: { id: string; email: string; role: string; sessionId: string }): string {
  const data = Buffer.from(JSON.stringify({ ...payload, exp: Date.now() + 7 * 24 * 60 * 60 * 1000 })).toString('base64url');
  const sig = crypto.createHmac('sha256', AUTH_SECRET).update(data).digest('base64url');
  return `${data}.${sig}`;
}

function verifyAuthToken(token: string): { id: string; email: string; role: string; sessionId?: string; exp: number } | null {
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [data, sig] = parts;
  const expected = crypto.createHmac('sha256', AUTH_SECRET).update(data).digest('base64url');
  if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) {
    return null;
  }
  try {
    const parsed = JSON.parse(Buffer.from(data, 'base64url').toString('utf8'));
    if (!parsed?.exp || Date.now() > parsed.exp) return null;
    return parsed;
  } catch {
    return null;
  }
}

async function recordAuditLog(actorEmail: string, actorName: string, action: string, target?: string, details?: string) {
  try {
    await pool.query(
      'INSERT INTO admin_audit_logs (actor_email, actor_name, action, target, details) VALUES ($1, $2, $3, $4, $5)',
      [actorEmail, actorName, action, target || null, details || null]
    );
  } catch (err) {
    console.warn('[Auth] Audit log insert warning:', err);
  }
}

async function requireAuthenticatedAdmin(req: express.Request, res: express.Response, next: express.NextFunction) {
  const authHeader = req.headers.authorization || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  const decoded = token ? verifyAuthToken(token) : null;
  if (!decoded) {
    return res.status(401).json({ success: false, error: 'Authentication required. Please sign in again.' });
  }
  try {
    const result = await pool.query(
      'SELECT id, name, email, role, is_active, active_session_id FROM admins WHERE LOWER(email) = $1',
      [decoded.email.toLowerCase()]
    );
    if (result.rows.length === 0 || result.rows[0].is_active === false) {
      return res.status(403).json({ success: false, error: 'Account is suspended or does not exist.' });
    }
    const adminRow = result.rows[0];
    if (!decoded.sessionId || !adminRow.active_session_id || decoded.sessionId !== adminRow.active_session_id) {
      return res.status(401).json({
        success: false,
        code: 'SESSION_TERMINATED',
        error: 'Your session was terminated because this account was signed in from another browser or device.',
      });
    }
    (req as express.Request & { authAdmin?: { id: number; name: string; email: string; role: string } }).authAdmin = {
      id: adminRow.id,
      name: adminRow.name,
      email: adminRow.email,
      role: adminRow.role,
    };
    return next();
  } catch {
    return res.status(500).json({ success: false, error: 'Unable to verify authentication.' });
  }
}

async function requireSuperadmin(req: express.Request, res: express.Response, next: express.NextFunction) {
  return requireAuthenticatedAdmin(req, res, () => {
    const authAdmin = (req as express.Request & { authAdmin?: { role: string } }).authAdmin;
    if (!authAdmin || authAdmin.role !== 'superadmin') {
      return res.status(403).json({ success: false, error: 'Only the superadmin can manage administrator accounts.' });
    }
    return next();
  });
}

app.use(cors());
app.use(express.json());

// Initialize PostgreSQL tables and seeds and ensure schema is ready before handling requests
void ensureDbInitialized();
app.use(async (_req, _res, next) => {
  await ensureDbInitialized();
  next();
});

// Health check
app.get(['/api/health', '/health'], async (_req, res) => {
  try {
    const result = await pool.query('SELECT NOW() as db_time');
    res.json({ status: 'ok', database: 'connected', time: result.rows[0]?.db_time });
  } catch (err) {
    res.status(200).json({ status: 'warning', database: 'offline_demo_mode', message: 'Operating in standalone demo mode' });
  }
});

// Admin Login endpoint
app.post(['/api/auth/login', '/auth/login'], async (req, res) => {
  const { email, password } = req.body;

  if (!email || !password) {
    return res.status(400).json({ success: false, error: 'Email and password are required.' });
  }

  const adminEmail = (process.env.ADMIN_EMAIL || process.env.VITE_ADMIN_EMAIL || 'automuskagent@gmail.com').trim().toLowerCase();
  const adminPassword = process.env.ADMIN_PASSWORD || process.env.VITE_ADMIN_PASSWORD || 'Admin@123';
  const trimmedEmail = email.trim().toLowerCase();
  const isMasterDemo = trimmedEmail === adminEmail && password === adminPassword;

  try {
    const result = await pool.query('SELECT * FROM admins WHERE LOWER(email) = $1', [trimmedEmail]);

    if (result.rows.length === 0) {
      if (isMasterDemo) {
        return res.json({
          success: true,
          user: {
            id: '1',
            name: 'Capermint Administrator',
            email: trimmedEmail,
            showroomName: 'Capermint Showroom',
            role: 'owner',
            createdAt: new Date().toISOString(),
            avatarUrl: `https://api.dicebear.com/7.x/initials/svg?seed=${encodeURIComponent('Capermint Administrator')}`,
          },
        });
      }

      return res.status(401).json({
        success: false,
        error: 'No administrator account found with this email. Please verify your credentials or register.',
      });
    }

    const admin = result.rows[0];
    if (admin.is_active === false) {
      return res.status(403).json({
        success: false,
        error: 'Your administrator account is suspended. Please contact the superadmin.',
      });
    }

    const isPasswordValid = await bcrypt.compare(password, admin.password_hash);

    if (!isPasswordValid) {
      return res.status(404).json({
        success: false,
        error: 'Incorrect password. Please enter the correct administrator password or use Forgot password.',
      });
    }

    const role = admin.role || 'admin';
    const permissions = admin.permissions || {};
    const sessionId = crypto.randomUUID();
    await pool.query('UPDATE admins SET active_session_id = $1 WHERE id = $2', [sessionId, admin.id]);
    const token = signAuthToken({ id: String(admin.id), email: admin.email, role, sessionId });

    return res.json({
      success: true,
      token,
      user: {
        id: String(admin.id),
        name: admin.name,
        email: admin.email,
        showroomName: 'Capermint Showroom',
        role,
        permissions,
        createdAt: admin.created_at,
        avatarUrl: `https://api.dicebear.com/7.x/initials/svg?seed=${encodeURIComponent(admin.name)}`,
      },
    });
  } catch (err) {
    console.warn('[JMS Backend] Database query notice:', err);

    // If master demo credentials used, gracefully return demo account even if DB is offline
    if (isMasterDemo) {
      return res.json({
        success: true,
        user: {
          id: '1',
          name: 'Capermint Administrator',
          email: trimmedEmail,
          showroomName: 'Capermint Showroom',
          role: 'owner',
          createdAt: new Date().toISOString(),
          avatarUrl: `https://api.dicebear.com/7.x/initials/svg?seed=${encodeURIComponent('Capermint Administrator')}`,
        },
      });
    }

    if (trimmedEmail === adminEmail) {
      return res.status(404).json({
        success: false,
        error: 'Incorrect password. Please enter the correct administrator password or use Forgot password.',
      });
    }

    return res.status(404).json({
      success: false,
      error: 'Incorrect email or password. Please verify your credentials and try again.',
    });
  }
});

// Verify active single-session token
app.get(['/api/auth/session', '/auth/session'], requireAuthenticatedAdmin, (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  const authAdmin = (req as express.Request & { authAdmin?: { id: number; name: string; email: string; role: string } }).authAdmin;
  return res.json({ success: true, user: authAdmin });
});

// Logout - clear active_session_id only if it matches the caller's session
app.post(['/api/auth/logout', '/auth/logout'], async (req, res) => {
  const authHeader = req.headers.authorization || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  const decoded = token ? verifyAuthToken(token) : null;
  if (decoded?.sessionId) {
    try {
      await pool.query(
        'UPDATE admins SET active_session_id = NULL WHERE LOWER(email) = $1 AND active_session_id = $2',
        [decoded.email.toLowerCase(), decoded.sessionId]
      );
    } catch {
      // Ignore DB errors on logout
    }
  }
  return res.json({ success: true });
});

type ModuleCrud = { read?: boolean; write?: boolean; update?: boolean; delete?: boolean };
type ModulePermissionsInput = Record<string, ModuleCrud>;

function deriveActionPermissions(modulePerms: ModulePermissionsInput | null | undefined) {
  const m = modulePerms || {};
  return {
    tag_visitors: Boolean(m.visitors?.write || m.visitors?.update || m.visit_purpose?.update),
    delete_visitors: Boolean(m.visitors?.delete),
    manage_employees: Boolean(m.attendance?.write || m.attendance?.delete),
    override_attendance: Boolean(m.attendance?.update),
    export_reports: Boolean(m.reports?.read || m.reports?.write),
    manage_cameras_zones: Boolean(m.cameras_zones?.write || m.cameras_zones?.update || m.cameras_zones?.delete),
    manage_store_settings: Boolean(m.store_settings?.update),
  };
}

// List Administrators (Superadmin only)
app.get(['/api/auth/admins', '/auth/admins'], requireSuperadmin, async (_req, res) => {
  try {
    const result = await pool.query(
      `SELECT a.id, a.name, a.email, a.role, a.is_active, a.permissions, a.role_id, r.name AS role_name, a.created_at
       FROM admins a
       LEFT JOIN roles r ON r.id = a.role_id
       ORDER BY a.id ASC`
    );
    return res.json({ success: true, admins: result.rows });
  } catch (err) {
    console.error('[Auth] List admins error:', err);
    return res.status(500).json({ success: false, error: 'Failed to load administrators.' });
  }
});

// Update Administrator permissions / status / password (Superadmin only)
app.patch(['/api/auth/admins/:id', '/auth/admins/:id'], requireSuperadmin, async (req, res) => {
  const targetId = parseInt(String(req.params.id), 10);
  const authAdmin = (req as express.Request & { authAdmin?: { id: number; name: string; email: string } }).authAdmin;
  if (!Number.isFinite(targetId)) {
    return res.status(400).json({ success: false, error: 'Invalid administrator ID.' });
  }
  const { permissions, is_active, password, role_id } = req.body || {};
  try {
    const existing = await pool.query('SELECT id, email, role FROM admins WHERE id = $1', [targetId]);
    if (existing.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Administrator not found.' });
    }
    const target = existing.rows[0];
    if (target.role === 'superadmin' && is_active === false) {
      return res.status(400).json({ success: false, error: 'Cannot suspend the superadmin account.' });
    }
    const updates: string[] = [];
    const values: unknown[] = [];
    const notes: string[] = [];
    if (role_id !== undefined && target.role !== 'superadmin') {
      if (role_id === null || role_id === '') {
        updates.push(`role_id = NULL`);
        notes.push('role unassigned');
      } else {
        const parsedRoleId = parseInt(String(role_id), 10);
        const roleRes = await pool.query('SELECT id, name, permissions FROM roles WHERE id = $1', [parsedRoleId]);
        if (roleRes.rows.length === 0) {
          return res.status(404).json({ success: false, error: 'Selected role not found.' });
        }
        values.push(parsedRoleId);
        updates.push(`role_id = $${values.length}`);
        values.push(JSON.stringify(deriveActionPermissions(roleRes.rows[0].permissions)));
        updates.push(`permissions = $${values.length}::jsonb`);
        notes.push(`role assigned (${roleRes.rows[0].name})`);
      }
    }
    if (permissions !== undefined && target.role !== 'superadmin') {
      values.push(JSON.stringify(permissions || {}));
      updates.push(`permissions = $${values.length}::jsonb`);
      notes.push('permissions updated');
    }
    if (typeof is_active === 'boolean' && target.role !== 'superadmin') {
      values.push(is_active);
      updates.push(`is_active = $${values.length}`);
      if (!is_active) {
        updates.push(`active_session_id = NULL`);
      }
      notes.push(is_active ? 'reactivated' : 'suspended');
    }
    if (typeof password === 'string' && password.length > 0) {
      const hash = await bcrypt.hash(password, 10);
      values.push(hash);
      updates.push(`password_hash = $${values.length}`);
      updates.push(`active_session_id = NULL`);
      notes.push('password reset');
    }
    if (updates.length === 0) {
      return res.status(400).json({ success: false, error: 'No valid fields to update.' });
    }
    values.push(targetId);
    const updated = await pool.query(
      `UPDATE admins SET ${updates.join(', ')} WHERE id = $${values.length} RETURNING id, name, email, role, is_active, permissions, created_at`,
      values
    );
    if (authAdmin) {
      await recordAuditLog(authAdmin.email, authAdmin.name, 'admin_updated', target.email, notes.join(', '));
    }
    return res.json({ success: true, admin: updated.rows[0] });
  } catch (err) {
    console.error('[Auth] Update admin error:', err);
    return res.status(500).json({ success: false, error: 'Failed to update administrator.' });
  }
});

// Delete Administrator (Superadmin only)
app.delete(['/api/auth/admins/:id', '/auth/admins/:id'], requireSuperadmin, async (req, res) => {
  const targetId = parseInt(String(req.params.id), 10);
  const authAdmin = (req as express.Request & { authAdmin?: { id: number; name: string; email: string } }).authAdmin;
  if (!Number.isFinite(targetId)) {
    return res.status(400).json({ success: false, error: 'Invalid administrator ID.' });
  }
  if (authAdmin && authAdmin.id === targetId) {
    return res.status(400).json({ success: false, error: 'You cannot delete the superadmin account.' });
  }
  try {
    const target = await pool.query('SELECT email, role FROM admins WHERE id = $1', [targetId]);
    if (target.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Administrator not found.' });
    }
    if (target.rows[0].role === 'superadmin') {
      return res.status(403).json({ success: false, error: 'Cannot delete a superadmin account.' });
    }
    await pool.query('DELETE FROM admins WHERE id = $1', [targetId]);
    if (authAdmin) {
      await recordAuditLog(authAdmin.email, authAdmin.name, 'admin_deleted', target.rows[0].email);
    }
    return res.json({ success: true });
  } catch (err) {
    console.error('[Auth] Delete admin error:', err);
    return res.status(500).json({ success: false, error: 'Failed to delete administrator.' });
  }
});

// Roles & Responsibility CRUD (Superadmin only)
app.get(['/api/auth/roles', '/auth/roles'], requireSuperadmin, async (_req, res) => {
  try {
    const result = await pool.query(
      `SELECT r.id, r.name, r.permissions, r.created_at, r.updated_at,
              COUNT(a.id)::int AS admin_count,
              COALESCE(
                json_agg(
                  json_build_object('id', a.id, 'name', a.name, 'email', a.email)
                  ORDER BY a.id ASC
                ) FILTER (WHERE a.id IS NOT NULL),
                '[]'::json
              ) AS assigned_admins
       FROM roles r
       LEFT JOIN admins a ON a.role_id = r.id
       GROUP BY r.id
       ORDER BY r.id ASC`
    );
    return res.json({ success: true, roles: result.rows });
  } catch (err) {
    console.error('[Auth] List roles error:', err);
    return res.status(500).json({ success: false, error: 'Failed to load roles.' });
  }
});

app.post(['/api/auth/roles', '/auth/roles'], requireSuperadmin, async (req, res) => {
  const { name, permissions, admin_ids } = req.body || {};
  const authAdmin = (req as express.Request & { authAdmin?: { name: string; email: string } }).authAdmin;
  const trimmedName = typeof name === 'string' ? name.trim() : '';
  if (!trimmedName) {
    return res.status(400).json({ success: false, error: 'Role name is required.' });
  }
  try {
    const dup = await pool.query('SELECT id FROM roles WHERE LOWER(name) = $1', [trimmedName.toLowerCase()]);
    if (dup.rows.length > 0) {
      return res.status(409).json({ success: false, error: 'A role with this name already exists.' });
    }
    const inserted = await pool.query(
      `INSERT INTO roles (name, permissions)
       VALUES ($1, $2::jsonb)
       RETURNING id, name, permissions, created_at, updated_at`,
      [trimmedName, JSON.stringify(permissions || {})]
    );
    const createdRole = inserted.rows[0];
    const cleanAdminIds = Array.isArray(admin_ids)
      ? admin_ids.map((v) => parseInt(String(v), 10)).filter((v) => Number.isFinite(v))
      : [];
    if (cleanAdminIds.length > 0) {
      const derived = deriveActionPermissions(permissions);
      await pool.query(
        `UPDATE admins SET role_id = $1, permissions = $2::jsonb WHERE id = ANY($3::int[]) AND role <> 'superadmin'`,
        [createdRole.id, JSON.stringify(derived), cleanAdminIds]
      );
    }
    if (authAdmin) {
      await recordAuditLog(authAdmin.email, authAdmin.name, 'role_created', trimmedName);
    }
    return res.status(201).json({ success: true, role: { ...createdRole, admin_count: cleanAdminIds.length } });
  } catch (err) {
    console.error('[Auth] Create role error:', err);
    return res.status(500).json({ success: false, error: 'Failed to create role.' });
  }
});

app.patch(['/api/auth/roles/:id', '/auth/roles/:id'], requireSuperadmin, async (req, res) => {
  const roleId = parseInt(String(req.params.id), 10);
  const authAdmin = (req as express.Request & { authAdmin?: { name: string; email: string } }).authAdmin;
  if (!Number.isFinite(roleId)) {
    return res.status(400).json({ success: false, error: 'Invalid role ID.' });
  }
  const { name, permissions, admin_ids } = req.body || {};
  try {
    const existing = await pool.query('SELECT id, name, permissions FROM roles WHERE id = $1', [roleId]);
    if (existing.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Role not found.' });
    }
    const updates: string[] = ['updated_at = CURRENT_TIMESTAMP'];
    const values: unknown[] = [];
    if (typeof name === 'string' && name.trim()) {
      const trimmedName = name.trim();
      const dup = await pool.query('SELECT id FROM roles WHERE LOWER(name) = $1 AND id <> $2', [trimmedName.toLowerCase(), roleId]);
      if (dup.rows.length > 0) {
        return res.status(409).json({ success: false, error: 'Another role with this name already exists.' });
      }
      values.push(trimmedName);
      updates.push(`name = $${values.length}`);
    }
    if (permissions !== undefined) {
      values.push(JSON.stringify(permissions || {}));
      updates.push(`permissions = $${values.length}::jsonb`);
    }
    values.push(roleId);
    const updated = await pool.query(
      `UPDATE roles SET ${updates.join(', ')} WHERE id = $${values.length}
       RETURNING id, name, permissions, created_at, updated_at`,
      values
    );
    const effectivePerms = permissions !== undefined ? permissions : existing.rows[0].permissions;
    const derived = deriveActionPermissions(effectivePerms);
    if (Array.isArray(admin_ids)) {
      const cleanAdminIds = admin_ids.map((v) => parseInt(String(v), 10)).filter((v) => Number.isFinite(v));
      await pool.query(`UPDATE admins SET role_id = NULL WHERE role_id = $1 AND role <> 'superadmin'`, [roleId]);
      if (cleanAdminIds.length > 0) {
        await pool.query(
          `UPDATE admins SET role_id = $1, permissions = $2::jsonb WHERE id = ANY($3::int[]) AND role <> 'superadmin'`,
          [roleId, JSON.stringify(derived), cleanAdminIds]
        );
      }
    } else if (permissions !== undefined) {
      await pool.query('UPDATE admins SET permissions = $1::jsonb WHERE role_id = $2', [JSON.stringify(derived), roleId]);
    }
    if (authAdmin) {
      await recordAuditLog(authAdmin.email, authAdmin.name, 'role_updated', updated.rows[0].name);
    }
    return res.json({ success: true, role: updated.rows[0] });
  } catch (err) {
    console.error('[Auth] Update role error:', err);
    return res.status(500).json({ success: false, error: 'Failed to update role.' });
  }
});

app.delete(['/api/auth/roles/:id', '/auth/roles/:id'], requireSuperadmin, async (req, res) => {
  const roleId = parseInt(String(req.params.id), 10);
  const authAdmin = (req as express.Request & { authAdmin?: { name: string; email: string } }).authAdmin;
  if (!Number.isFinite(roleId)) {
    return res.status(400).json({ success: false, error: 'Invalid role ID.' });
  }
  try {
    const existing = await pool.query('SELECT id, name FROM roles WHERE id = $1', [roleId]);
    if (existing.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Role not found.' });
    }
    await pool.query('DELETE FROM roles WHERE id = $1', [roleId]);
    if (authAdmin) {
      await recordAuditLog(authAdmin.email, authAdmin.name, 'role_deleted', existing.rows[0].name);
    }
    return res.json({ success: true });
  } catch (err) {
    console.error('[Auth] Delete role error:', err);
    return res.status(500).json({ success: false, error: 'Failed to delete role.' });
  }
});

// Audit Logs (Superadmin read, any authenticated admin write)
app.get(['/api/auth/audit', '/auth/audit'], requireSuperadmin, async (_req, res) => {
  try {
    const result = await pool.query(
      'SELECT id, actor_email, actor_name, action, target, details, created_at FROM admin_audit_logs ORDER BY created_at DESC LIMIT 100'
    );
    return res.json({ success: true, logs: result.rows });
  } catch (err) {
    console.error('[Auth] Audit list error:', err);
    return res.status(500).json({ success: false, error: 'Failed to load audit logs.' });
  }
});

app.post(['/api/auth/audit', '/auth/audit'], requireAuthenticatedAdmin, async (req, res) => {
  const authAdmin = (req as express.Request & { authAdmin?: { name: string; email: string } }).authAdmin;
  const { action, target, details } = req.body || {};
  if (!action || typeof action !== 'string') {
    return res.status(400).json({ success: false, error: 'Action is required.' });
  }
  if (authAdmin) {
    await recordAuditLog(authAdmin.email, authAdmin.name, action.slice(0, 100), target ? String(target).slice(0, 255) : undefined, details ? String(details).slice(0, 1000) : undefined);
  }
  return res.status(201).json({ success: true });
});

// Admin Registration endpoint (Superadmin only)
app.post(['/api/auth/register', '/auth/register'], requireSuperadmin, async (req, res) => {
  const { name, email, password, permissions, role_id } = req.body;
  const authAdmin = (req as express.Request & { authAdmin?: { name: string; email: string } }).authAdmin;

  if (!name || !email || !password) {
    return res.status(400).json({ success: false, error: 'All fields are required.' });
  }

  const trimmedEmail = email.trim().toLowerCase();

  try {
    const checkUser = await pool.query('SELECT id FROM admins WHERE LOWER(email) = $1', [trimmedEmail]);

    if (checkUser.rows.length > 0) {
      return res.status(409).json({
        success: false,
        error: 'An administrator with this email is already registered. Please sign in.',
      });
    }

    let resolvedPerms = permissions || {};
    let resolvedRoleId: number | null = null;
    if (role_id !== undefined && role_id !== null && role_id !== '') {
      const parsedRoleId = parseInt(String(role_id), 10);
      const roleRes = await pool.query('SELECT id, permissions FROM roles WHERE id = $1', [parsedRoleId]);
      if (roleRes.rows.length === 0) {
        return res.status(404).json({ success: false, error: 'Selected role not found.' });
      }
      resolvedRoleId = parsedRoleId;
      resolvedPerms = deriveActionPermissions(roleRes.rows[0].permissions);
    }

    const hashedPassword = await bcrypt.hash(password, 10);
    const insertRes = await pool.query(
      'INSERT INTO admins (name, email, password_hash, role, is_active, permissions, role_id) VALUES ($1, $2, $3, $4, TRUE, $5::jsonb, $6) RETURNING id, name, email, role, is_active, permissions, role_id, created_at',
      [name.trim(), trimmedEmail, hashedPassword, 'admin', JSON.stringify(resolvedPerms), resolvedRoleId]
    );

    const newAdmin = insertRes.rows[0];
    if (authAdmin) {
      await recordAuditLog(authAdmin.email, authAdmin.name, 'admin_created', newAdmin.email);
    }
    return res.status(201).json({
      success: true,
      user: {
        id: String(newAdmin.id),
        name: newAdmin.name,
        email: newAdmin.email,
        showroomName: 'Capermint Showroom',
        role: 'admin',
        createdAt: newAdmin.created_at,
        avatarUrl: `https://api.dicebear.com/7.x/initials/svg?seed=${encodeURIComponent(newAdmin.name)}`,
      },
    });
  } catch (err) {
    console.error('Registration error:', err);
    return res.status(500).json({ success: false, error: 'Database registration error.' });
  }
});

// SMTP Transporter for Password Reset
function getSmtpTransporter() {
  const host = process.env.SMTP_HOST || 'smtp.gmail.com';
  const port = parseInt(process.env.SMTP_PORT || '587', 10);
  const user = process.env.SMTP_USER || 'capermintt3@gmail.com';
  const pass = process.env.SMTP_PASS || process.env.GMAIL_APP_PASSWORD || '';

  if (!pass || pass === 'your_gmail_app_password_here') {
    return null;
  }

  return nodemailer.createTransport({
    host,
    port,
    secure: port === 465,
    auth: { user, pass },
  });
}

// Forgot Password - Send 6-digit OTP via SMTP
app.post(['/api/auth/forgot-password', '/auth/forgot-password'], async (req, res) => {
  const { email } = req.body;

  if (!email || typeof email !== 'string') {
    return res.status(400).json({ success: false, error: 'A valid email address is required.' });
  }

  const trimmedEmail = email.trim().toLowerCase();
  const transporter = getSmtpTransporter();
  if (!transporter) {
    return res.status(500).json({
      success: false,
      error: 'SMTP is not configured. Please set SMTP_PASS (Gmail App Password for capermintt3@gmail.com) in dashboard/.env.',
    });
  }

  try {
    const userRes = await pool.query('SELECT id, name, email, role FROM admins WHERE LOWER(email) = $1', [trimmedEmail]);

    if (userRes.rows.length === 0) {
      return res.status(404).json({
        success: false,
        error: 'No administrator account found for this email address.',
      });
    }

    const admin = userRes.rows[0];
    if (admin.role !== 'superadmin') {
      return res.status(403).json({
        success: false,
        error: 'Password recovery is restricted to the superadmin account. Please contact your superadmin to reset your password.',
      });
    }
    const code = crypto.randomInt(100000, 1000000).toString();

    await pool.query('UPDATE password_reset_tokens SET used = TRUE WHERE LOWER(email) = $1 AND used = FALSE', [
      trimmedEmail,
    ]);

    await pool.query(
      `INSERT INTO password_reset_tokens (email, token, expires_at)
       VALUES ($1, $2, NOW() + INTERVAL '15 minutes')`,
      [trimmedEmail, code]
    );

    const fromAddress = process.env.SMTP_FROM || 'Capermint Intelligence <capermintt3@gmail.com>';
    await transporter.sendMail({
      from: fromAddress,
      to: admin.email,
      subject: 'Capermint Intelligence — Admin Password Reset Code',
      text: `Hello ${admin.name},\n\nYour password reset verification code is: ${code}\n\nThis code expires in 15 minutes. If you did not request this, please ignore this email.\n\n— Capermint Intelligence`,
      html: `
        <div style="font-family: Arial, sans-serif; max-width: 480px; margin: 0 auto; padding: 24px; border: 1px solid #e2e8f0; border-radius: 12px;">
          <h2 style="color: #0f172a; margin-top: 0;">Admin Password Reset</h2>
          <p style="color: #475569; font-size: 14px;">Hello ${admin.name},</p>
          <p style="color: #475569; font-size: 14px;">Use the verification code below to reset your Capermint Intelligence administrator password:</p>
          <div style="background: #f1f5f9; border: 1px solid #cbd5e1; border-radius: 8px; padding: 16px; text-align: center; margin: 20px 0;">
            <span style="font-family: monospace; font-size: 28px; font-weight: bold; letter-spacing: 6px; color: #1d4ed8;">${code}</span>
          </div>
          <p style="color: #64748b; font-size: 12px;">This code expires in 15 minutes. If you did not request a password reset, you can safely ignore this email.</p>
        </div>
      `,
    });

    return res.json({
      success: true,
      message: 'A 6-digit verification code has been sent to your email.',
    });
  } catch (err) {
    console.error('[SMTP] Forgot password error:', err);
    return res.status(500).json({
      success: false,
      error: 'Failed to send reset email. Please verify SMTP credentials in dashboard/.env.',
    });
  }
});

// Reset Password - Verify 6-digit code and update password
app.post(['/api/auth/reset-password', '/auth/reset-password'], async (req, res) => {
  const { email, code, newPassword } = req.body;

  if (!email || !code || !newPassword) {
    return res.status(400).json({ success: false, error: 'Email, verification code, and new password are required.' });
  }

  if (typeof newPassword !== 'string' || newPassword.length < 8) {
    return res.status(400).json({ success: false, error: 'New password must be at least 8 characters long.' });
  }

  const trimmedEmail = String(email).trim().toLowerCase();
  const trimmedCode = String(code).trim();

  try {
    const adminRes = await pool.query('SELECT id, role FROM admins WHERE LOWER(email) = $1', [trimmedEmail]);
    if (adminRes.rows.length === 0 || adminRes.rows[0].role !== 'superadmin') {
      return res.status(403).json({
        success: false,
        error: 'Password recovery is restricted to the superadmin account.',
      });
    }

    const tokenRes = await pool.query(
      `SELECT id FROM password_reset_tokens
       WHERE LOWER(email) = $1 AND token = $2 AND used = FALSE AND expires_at > NOW()
       ORDER BY created_at DESC LIMIT 1`,
      [trimmedEmail, trimmedCode]
    );

    if (tokenRes.rows.length === 0) {
      return res.status(400).json({ success: false, error: 'Invalid or expired verification code.' });
    }

    const hashedPassword = await bcrypt.hash(newPassword, 10);
    await pool.query('UPDATE admins SET password_hash = $1, active_session_id = NULL WHERE LOWER(email) = $2', [hashedPassword, trimmedEmail]);
    await pool.query('UPDATE password_reset_tokens SET used = TRUE WHERE id = $1', [tokenRes.rows[0].id]);

    return res.json({ success: true, message: 'Password has been reset successfully. You can now sign in.' });
  } catch (err) {
    console.error('[Auth] Reset password error:', err);
    return res.status(500).json({ success: false, error: 'Failed to reset password.' });
  }
});

// Change Password - Superadmin only: verify current password and update to a new password
app.post(['/api/auth/change-password', '/auth/change-password'], requireSuperadmin, async (req, res) => {
  const { email, currentPassword, newPassword } = req.body;

  if (!email || !currentPassword || !newPassword) {
    return res.status(400).json({
      success: false,
      error: 'Email, current password, and new password are required.',
    });
  }

  if (typeof newPassword !== 'string' || newPassword.length < 8) {
    return res.status(400).json({
      success: false,
      error: 'New password must be at least 8 characters long.',
    });
  }

  if (currentPassword === newPassword) {
    return res.status(400).json({
      success: false,
      error: 'New password must be different from your current password.',
    });
  }

  const trimmedEmail = String(email).trim().toLowerCase();

  try {
    const result = await pool.query('SELECT id, role, password_hash FROM admins WHERE LOWER(email) = $1', [trimmedEmail]);

    if (result.rows.length === 0) {
      return res.status(404).json({
        success: false,
        error: 'Administrator account not found.',
      });
    }

    const admin = result.rows[0];
    if (admin.role !== 'superadmin') {
      return res.status(403).json({
        success: false,
        error: 'Only the superadmin can change their password here.',
      });
    }
    const isCurrentValid = await bcrypt.compare(currentPassword, admin.password_hash);

    if (!isCurrentValid) {
      return res.status(401).json({
        success: false,
        error: 'Current password is incorrect.',
      });
    }

    const hashedPassword = await bcrypt.hash(newPassword, 10);
    await pool.query('UPDATE admins SET password_hash = $1, active_session_id = NULL WHERE id = $2', [hashedPassword, admin.id]);

    return res.json({ success: true, message: 'Admin password updated successfully.' });
  } catch (err) {
    console.error('[Auth] Change password error:', err);
    return res.status(500).json({ success: false, error: 'Failed to update password.' });
  }
});

// Start server locally when not running in Vercel Serverless environment
if (!process.env.VERCEL) {
  app.listen(PORT, () => {
    console.log(`[JMS Backend] PostgreSQL API Server running on port ${PORT}`);
  });
}

export default app;
