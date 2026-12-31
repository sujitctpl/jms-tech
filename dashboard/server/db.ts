import 'dotenv/config';
import { Pool } from 'pg';
import bcrypt from 'bcryptjs';

const connectionString = process.env.DATABASE_URL || process.env.POSTGRES_URL;
const isProdEnv = (process.env.VITE_APP_ENV || 'LOCAL').trim().toUpperCase() === 'PROD';
const pgPrefix = isProdEnv ? 'PROD_' : 'LOCAL_';
const pgDatabaseName = process.env[`${pgPrefix}PGDATABASE`] || process.env.PGDATABASE || 'jms_showroom_db';

export const pool = new Pool(
  connectionString
    ? {
        connectionString,
        ssl: { rejectUnauthorized: false },
      }
    : {
        user: process.env[`${pgPrefix}PGUSER`] || process.env.PGUSER || 'postgres',
        host: process.env[`${pgPrefix}PGHOST`] || process.env.PGHOST || 'localhost',
        database: pgDatabaseName,
        password: process.env[`${pgPrefix}PGPASSWORD`] || process.env.PGPASSWORD || 'postgres',
        port: parseInt(process.env[`${pgPrefix}PGPORT`] || process.env.PGPORT || '5432', 10),
      }
);

let initPromise: Promise<boolean> | null = null;

export async function initDatabase(): Promise<boolean> {
  try {
    const client = await pool.connect();
    console.log(`[PostgreSQL] Connected to ${pgDatabaseName} (${isProdEnv ? 'PROD' : 'LOCAL'}) successfully.`);

    // Create roles table
    await client.query(`
      CREATE TABLE IF NOT EXISTS roles (
        id SERIAL PRIMARY KEY,
        name VARCHAR(120) UNIQUE NOT NULL,
        permissions JSONB NOT NULL DEFAULT '{}'::jsonb,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );
    `);

    // Create admins table
    await client.query(`
      CREATE TABLE IF NOT EXISTS admins (
        id SERIAL PRIMARY KEY,
        name VARCHAR(255) NOT NULL,
        email VARCHAR(255) UNIQUE NOT NULL,
        password_hash VARCHAR(255) NOT NULL,
        role VARCHAR(50) DEFAULT 'admin',
        is_active BOOLEAN DEFAULT TRUE,
        permissions JSONB DEFAULT '{}'::jsonb,
        role_id INTEGER REFERENCES roles(id) ON DELETE SET NULL,
        active_session_id VARCHAR(128),
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );
    `);
    await client.query(`ALTER TABLE admins ADD COLUMN IF NOT EXISTS is_active BOOLEAN DEFAULT TRUE;`);
    await client.query(`ALTER TABLE admins ADD COLUMN IF NOT EXISTS permissions JSONB DEFAULT '{}'::jsonb;`);
    await client.query(`ALTER TABLE admins ADD COLUMN IF NOT EXISTS role_id INTEGER REFERENCES roles(id) ON DELETE SET NULL;`);
    await client.query(`ALTER TABLE admins ADD COLUMN IF NOT EXISTS active_session_id VARCHAR(128);`);

    // Create admin audit logs table
    await client.query(`
      CREATE TABLE IF NOT EXISTS admin_audit_logs (
        id SERIAL PRIMARY KEY,
        actor_email VARCHAR(255) NOT NULL,
        actor_name VARCHAR(255) NOT NULL,
        action VARCHAR(100) NOT NULL,
        target VARCHAR(255),
        details TEXT,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );
    `);

    // Create password reset tokens table
    await client.query(`
      CREATE TABLE IF NOT EXISTS password_reset_tokens (
        id SERIAL PRIMARY KEY,
        email VARCHAR(255) NOT NULL,
        token VARCHAR(32) NOT NULL,
        expires_at TIMESTAMP WITH TIME ZONE NOT NULL,
        used BOOLEAN DEFAULT FALSE,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );
    `);

    // Check if default superadmin exists (and ensure primary ADMIN_EMAIL has superadmin role)
    const defaultAdminEmail = (process.env.ADMIN_EMAIL || process.env.VITE_ADMIN_EMAIL || 'automuskagent@gmail.com').trim().toLowerCase();
    const defaultAdminPassword = process.env.ADMIN_PASSWORD || process.env.VITE_ADMIN_PASSWORD || 'Admin@123';
    const checkAdmin = await client.query('SELECT * FROM admins WHERE LOWER(email) = $1', [defaultAdminEmail]);
    if (checkAdmin.rows.length === 0) {
      const defaultHash = await bcrypt.hash(defaultAdminPassword, 10);
      await client.query(
        'INSERT INTO admins (name, email, password_hash, role) VALUES ($1, $2, $3, $4)',
        ['Capermint Administrator', defaultAdminEmail, defaultHash, 'superadmin']
      );
      console.log(`[PostgreSQL] Default superadmin account seeded: ${defaultAdminEmail}`);
    } else if (checkAdmin.rows[0].role !== 'superadmin') {
      await client.query('UPDATE admins SET role = $1 WHERE id = $2', ['superadmin', checkAdmin.rows[0].id]);
    }

    client.release();
    return true;
  } catch (error) {
    console.error('[PostgreSQL] Database initialization error:', error);
    return false;
  }
}

export async function ensureDbInitialized(): Promise<boolean> {
  if (!initPromise) {
    initPromise = initDatabase().then((ok) => {
      if (!ok) {
        initPromise = null;
      }
      return ok;
    });
  }
  return initPromise;
}
