import express from 'express';
import pg from 'pg';
import crypto from 'crypto';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = process.env.PORT || 3000;
const AGENT_PASSWORD = process.env.AGENT_PASSWORD || 'admin123';

if (!process.env.DATABASE_URL) {
  console.warn('Warning: DATABASE_URL is not set. Database queries will fail until configured.');
}

const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL ? { rejectUnauthorized: false } : false
});

// خدمة الملفات الثابتة من المجلد الرئيسي ومجلد public إن وُجد
app.use(express.static(__dirname));
app.use(express.static(path.join(__dirname, 'public')));

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

function generateCode(length = 6) {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(length);
  let out = '';
  for (let i = 0; i < length; i++) {
    out += chars[bytes[i] % chars.length];
  }
  return out;
}

function formatBalance(num) {
  return Number(num || 0).toFixed(2);
}

async function initDatabase() {
  if (!process.env.DATABASE_URL) {
    return;
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`
      CREATE TABLE IF NOT EXISTS players (
        id SERIAL PRIMARY KEY,
        username VARCHAR(64) UNIQUE NOT NULL,
        display_name VARCHAR(120) NOT NULL,
        balance NUMERIC(12, 2) NOT NULL DEFAULT 0,
        created_at TIMESTAMP NOT NULL DEFAULT NOW()
      );
    `);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Database initialization error:', err);
  } finally {
    client.release();
  }
}

// مسار صريح لفتح صفحة الوكيل
app.get('/agent.html', (req, res) => {
  res.sendFile(path.join(__dirname, 'agent.html'));
});

// مسار افتراضي للصفحة الرئيسية
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'agent.html'), (err) => {
    if (err) {
      res.status(200).send('GameDADDY server is running.');
    }
  });
});

// فحص حالة الخادم
app.get('/health', (req, res) => {
  res.status(200).json({ ok: true });
});

// تشغيل الخادم بعد محاولة تهيئة قاعدة البيانات
initDatabase()
  .catch((err) => {
    console.error('Startup init error:', err);
  })
  .finally(() => {
    app.listen(PORT, () => {
      console.log(`Server listening on port ${PORT}`);
    });
  });
