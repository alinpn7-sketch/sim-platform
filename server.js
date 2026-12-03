import express from 'express';
import pg from 'pg';
import crypto from 'crypto';
import path from 'path';
import { fileURLToPath } from 'url';

const { Pool } = pg;
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = process.env.PORT || 3000;
const AGENT_PASSWORD = process.env.AGENT_PASSWORD || 'admin123';

if (!process.env.DATABASE_URL) {
  console.warn('Warning: DATABASE_URL is not set. Database queries will fail until configured.');
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL ? { rejectUnauthorized: false } : false
});

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

function generateCode(length = 8) {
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
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    await client.query(`
      CREATE TABLE IF NOT EXISTS players (
        id INTEGER PRIMARY KEY,
        username VARCHAR(64) UNIQUE NOT NULL,
        display_name VARCHAR(120) NOT NULL,
        balance NUMERIC(14, 2) NOT NULL DEFAULT 0.00,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS transfers (
        id SERIAL PRIMARY KEY,
        code VARCHAR(32) UNIQUE NOT NULL,
        sender_player_id INTEGER NOT NULL REFERENCES players(id),
        recipient_player_id INTEGER REFERENCES players(id),
        amount NUMERIC(14, 2) NOT NULL CHECK (amount > 0),
        status VARCHAR(20) NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'CLAIMED', 'CANCELLED')),
        note VARCHAR(255),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        claimed_at TIMESTAMPTZ
      );
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS transactions (
        id SERIAL PRIMARY KEY,
        player_id INTEGER NOT NULL REFERENCES players(id),
        type VARCHAR(40) NOT NULL,
        amount NUMERIC(14, 2) NOT NULL,
        balance_before NUMERIC(14, 2) NOT NULL,
        balance_after NUMERIC(14, 2) NOT NULL,
        reference_code VARCHAR(64),
        description VARCHAR(255),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_transfers_status ON transfers(status);
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_transactions_player_id ON transactions(player_id, id DESC);
    `);

    const { rows } = await client.query('SELECT COUNT(*)::int AS count FROM players');
    const existingCount = rows[0]?.count || 0;

    if (existingCount < 1000) {
      const insertValues = [];
      const params = [];
      let idx = 1;

      for (let i = 1; i <= 1000; i++) {
        const padded = String(i).padStart(4, '0');
        const username = `player${padded}`;
        const displayName = `Player ${i}`;
        const initialBalance = '1000.00';
        params.push(i, username, displayName, initialBalance);
        insertValues.push(`($${idx}, $${idx + 1}, $${idx + 2}, $${idx + 3})`);
        idx += 4;
      }

      await client.query(
        `
        INSERT INTO players (id, username, display_name, balance)
        VALUES ${insertValues.join(', ')}
        ON CONFLICT (id) DO NOTHING;
        `,
        params
      );

      await client.query(`
        INSERT INTO transactions (player_id, type, amount, balance_before, balance_after, reference_code, description)
        SELECT id, 'SEED_BONUS', 1000.00, 0.00, balance, 'INIT-1000', 'Initial virtual simulation balance'
        FROM players p
        WHERE NOT EXISTS (
          SELECT 1 FROM transactions t WHERE t.player_id = p.id AND t.type = 'SEED_BONUS'
        );
      `);
    }

    await client.query('COMMIT');
    console.log('Database initialized with 1,000 simulated players.');
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Database initialization error:', err);
    throw err;
  } finally {
    client.release();
  }
}

function requireAgentAuth(req, res, next) {
  const provided = req.headers['x-agent-password'] || req.query.password || req.body?.agentPassword;
  if (!provided || String(provided) !== String(AGENT_PASSWORD)) {
    return res.status(401).json({ error: 'Unauthorized: invalid agent password.' });
  }
  next();
}

function resolvePlayerIdentifier(raw) {
  if (raw === undefined || raw === null) return null;
  const cleaned = String(raw).trim().toLowerCase();
  if (!cleaned) return null;

  if (/^\d+$/.test(cleaned)) {
    const num = Number(cleaned);
    if (num >= 1 && num <= 1000) {
      return { by: 'id', value: num };
    }
  }

  const matchShort = cleaned.match(/^player(\d+)$/);
  if (matchShort) {
    const num = Number(matchShort[1]);
    if (num >= 1 && num <= 1000) {
      return { by: 'id', value: num };
    }
  }

  return { by: 'username', value: cleaned };
}

async function findPlayer(client, rawIdentifier) {
  const resolved = resolvePlayerIdentifier(rawIdentifier);
  if (!resolved) return null;

  if (resolved.by === 'id') {
    const { rows } = await client.query('SELECT * FROM players WHERE id = $1', [resolved.value]);
    return rows[0] || null;
  } else {
    const { rows } = await client.query('SELECT * FROM players WHERE LOWER(username) = $1', [resolved.value]);
    return rows[0] || null;
  }
}

app.get('/api/health', async (req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({ ok: true, service: 'virtual-points-simulation', db: 'connected' });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get('/api/player/:identifier', async (req, res) => {
  const client = await pool.connect();
  try {
    const player = await findPlayer(client, req.params.identifier);
    if (!player) {
      return res.status(404).json({ error: 'Player not found. Use ID (1-1000) or username like player0001.' });
    }

    const txRes = await client.query(
      `SELECT id, type, amount, balance_before, balance_after, reference_code, description, created_at
       FROM transactions
       WHERE player_id = $1
       ORDER BY id DESC
       LIMIT 25`,
      [player.id]
    );

    const sentPendingRes = await client.query(
      `SELECT id, code, amount, status, note, created_at
       FROM transfers
       WHERE sender_player_id = $1 AND status = 'PENDING'
       ORDER BY id DESC
       LIMIT 20`,
      [player.id]
    );

    res.json({
      player: {
        ...player,
        balance: formatBalance(player.balance)
      },
      transactions: txRes.rows.map(t => ({
        ...t,
        amount: formatBalance(t.amount),
        balance_before: formatBalance(t.balance_before),
        balance_after: formatBalance(t.balance_after)
      })),
      pending_sent_transfers: sentPendingRes.rows.map(tr => ({
        ...tr,
        amount: formatBalance(tr.amount)
      }))
    });
  } catch (err) {
    console.error('GET /api/player error:', err);
    res.status(500).json({ error: 'Internal server error' });
  } finally {
    client.release();
  }
});

app.post('/api/transfers/send', async (req, res) => {
  const { sender, amount, note } = req.body || {};
  const numericAmount = Number(amount);

  if (!sender) {
    return res.status(400).json({ error: 'Sender ID or username is required.' });
  }
  if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
    return res.status(400).json({ error: 'Amount must be a positive number.' });
  }

  const roundedAmount = Number(numericAmount.toFixed(2));
  if (roundedAmount <= 0) {
    return res.status(400).json({ error: 'Amount is too small.' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const senderBasic = await findPlayer(client, sender);
    if (!senderBasic) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Sender player not found.' });
    }

    const { rows: lockedRows } = await client.query(
      'SELECT * FROM players WHERE id = $1 FOR UPDATE',
      [senderBasic.id]
    );
    const lockedSender = lockedRows[0];
    const currentBalance = Number(lockedSender.balance);

    if (currentBalance < roundedAmount) {
      await client.query('ROLLBACK');
      return res.status(400).json({
        error: `Insufficient balance. Current balance: ${formatBalance(currentBalance)}`
      });
    }

    const newBalance = Number((currentBalance - roundedAmount).toFixed(2));

    await client.query(
      'UPDATE players SET balance = $1, updated_at = NOW() WHERE id = $2',
      [newBalance, lockedSender.id]
    );

    let code = '';
    let insertedTransfer = null;
    for (let attempt = 0; attempt < 10; attempt++) {
      code = generateCode(8);
      try {
        const ins = await client.query(
          `INSERT INTO transfers (code, sender_player_id, amount, status, note)
           VALUES ($1, $2, $3, 'PENDING', $4)
           RETURNING *`,
          [code, lockedSender.id, roundedAmount, note ? String(note).slice(0, 250) : null]
        );
        insertedTransfer = ins.rows[0];
        break;
      } catch (e) {
        if (e.code !== '23505') throw e;
      }
    }

    if (!insertedTransfer) {
      throw new Error('Could not generate unique transfer code.');
    }

    await client.query(
      `INSERT INTO transactions (player_id, type, amount, balance_before, balance_after, reference_code, description)
       VALUES ($1, 'TRANSFER_SEND_LOCK', $2, $3, $4, $5, $6)`,
      [
        lockedSender.id,
        roundedAmount,
        currentBalance,
        newBalance,
        code,
        `Sent claim code ${code}`
      ]
    );

    await client.query('COMMIT');

    res.status(201).json({
      message: 'Transfer code created successfully.',
      transfer: {
        ...insertedTransfer,
        amount: formatBalance(insertedTransfer.amount)
      },
      sender: {
        id: lockedSender.id,
        username: lockedSender.username,
        balance_before: formatBalance(currentBalance),
        balance_after: formatBalance(newBalance)
      }
    });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('POST /api/transfers/send error:', err);
    res.status(500).json({ error: 'Failed to create transfer code.' });
  } finally {
    client.release();
  }
});

app.post('/api/transfers/claim', async (req, res) => {
  const { code, claimer } = req.body || {};
  const cleanCode = String(code || '').trim().toUpperCase();

  if (!cleanCode) {
    return res.status(400).json({ error: 'Transfer code is required.' });
  }
  if (!claimer) {
    return res.status(400).json({ error: 'Claimer ID or username is required.' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const claimerBasic = await findPlayer(client, claimer);
    if (!claimerBasic) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Claimer player not found.' });
    }

    const { rows: transferRows } = await client.query(
      'SELECT * FROM transfers WHERE code = $1 FOR UPDATE',
      [cleanCode]
    );

    if (transferRows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Transfer code not found.' });
    }

    const transfer = transferRows[0];
    if (transfer.status !== 'PENDING') {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: `Transfer code is already ${transfer.status}.` });
    }

    const { rows: claimerLockedRows } = await client.query(
      'SELECT * FROM players WHERE id = $1 FOR UPDATE',
      [claimerBasic.id]
    );
    const lockedClaimer = claimerLockedRows[0];

    const amount = Number(transfer.amount);
    const beforeBal = Number(lockedClaimer.balance);
    const afterBal = Number((beforeBal + amount).toFixed(2));

    await client.query(
      'UPDATE players SET balance = $1, updated_at = NOW() WHERE id = $2',
      [afterBal, lockedClaimer.id]
    );

    const { rows: updatedTransferRows } = await client.query(
      `UPDATE transfers
       SET status = 'CLAIMED', recipient_player_id = $1, claimed_at = NOW()
       WHERE id = $2
       RETURNING *`,
      [lockedClaimer.id, transfer.id]
    );

    await client.query(
      `INSERT INTO transactions (player_id, type, amount, balance_before, balance_after, reference_code, description)
       VALUES ($1, 'TRANSFER_CLAIM', $2, $3, $4, $5, $6)`,
      [
        lockedClaimer.id,
        amount,
        beforeBal,
        afterBal,
        cleanCode,
        `Claimed transfer code ${cleanCode} from player #${transfer.sender_player_id}`
      ]
    );

    await client.query('COMMIT');

    res.json({
      message: 'Transfer claimed successfully.',
      transfer: {
        ...updatedTransferRows[0],
        amount: formatBalance(updatedTransferRows[0].amount)
      },
      claimer: {
        id: lockedClaimer.id,
        username: lockedClaimer.username,
        balance_before: formatBalance(beforeBal),
        balance_after: formatBalance(afterBal)
      }
    });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('POST /api/transfers/claim error:', err);
    res.status(500).json({ error: 'Failed to claim transfer code.' });
  } finally {
    client.release();
  }
});

app.get('/api/agent/overview', requireAgentAuth, async (req, res) => {
  const client = await pool.connect();
  try {
    const statsRes = await client.query(`
      SELECT
        (SELECT COUNT(*)::int FROM players) AS total_players,
        (SELECT COALESCE(SUM(balance), 0) FROM players) AS total_player_balance,
        (SELECT COUNT(*)::int FROM transfers WHERE status = 'PENDING') AS pending_transfers_count,
        (SELECT COALESCE(SUM(amount), 0) FROM transfers WHERE status = 'PENDING') AS pending_transfers_amount,
        (SELECT COUNT(*)::int FROM transfers WHERE status = 'CLAIMED') AS claimed_transfers_count,
        (SELECT COALESCE(SUM(amount), 0) FROM transfers WHERE status = 'CLAIMED') AS claimed_transfers_amount,
        (SELECT COUNT(*)::int FROM transactions) AS total_transactions
    `);

    const playersRes = await client.query(`
      SELECT id, username, display_name, balance, updated_at
      FROM players
      ORDER BY id ASC
      LIMIT 1000
    `);

    const transfersRes = await client.query(`
      SELECT
        t.id,
        t.code,
        t.sender_player_id,
        sp.username AS sender_username,
        t.recipient_player_id,
        rp.username AS recipient_username,
        t.amount,
        t.status,
        t.note,
        t.created_at,
        t.claimed_at
      FROM transfers t
      LEFT JOIN players sp ON sp.id = t.sender_player_id
      LEFT JOIN players rp ON rp.id = t.recipient_player_id
      ORDER BY t.id DESC
      LIMIT 100
    `);

    const txRes = await client.query(`
      SELECT
        tx.id,
        tx.player_id,
        p.username,
        tx.type,
        tx.amount,
        tx.balance_before,
        tx.balance_after,
        tx.reference_code,
        tx.description,
        tx.created_at
      FROM transactions tx
      LEFT JOIN players p ON p.id = tx.player_id
      ORDER BY tx.id DESC
      LIMIT 100
    `);

    const s = statsRes.rows[0];
    res.json({
      stats: {
        total_players: s.total_players,
        total_player_balance: formatBalance(s.total_player_balance),
        pending_transfers_count: s.pending_transfers_count,
        pending_transfers_amount: formatBalance(s.pending_transfers_amount),
        claimed_transfers_count: s.claimed_transfers_count,
        claimed_transfers_amount: formatBalance(s.claimed_transfers_amount),
        total_transactions: s.total_transactions
      },
      players: playersRes.rows.map(p => ({
        ...p,
        balance: formatBalance(p.balance)
      })),
      transfers: transfersRes.rows.map(t => ({
        ...t,
        amount: formatBalance(t.amount)
      })),
      transactions: txRes.rows.map(tx => ({
        ...tx,
        amount: formatBalance(tx.amount),
        balance_before: formatBalance(tx.balance_before),
        balance_after: formatBalance(tx.balance_after)
      }))
    });
  } catch (err) {
    console.error('GET /api/agent/overview error:', err);
    res.status(500).json({ error: 'Failed to load agent overview.' });
  } finally {
    client.release();
  }
});

app.post('/api/agent/adjust-balance', requireAgentAuth, async (req, res) => {
  const { player, amount, mode, reason } = req.body || {};
  const numericAmount = Number(amount);

  if (!player) {
    return res.status(400).json({ error: 'Player ID or username is required.' });
  }
  if (!Number.isFinite(numericAmount) || numericAmount < 0) {
    return res.status(400).json({ error: 'Amount must be a non-negative number.' });
  }

  const cleanMode = String(mode || 'ADD').toUpperCase();
  if (!['ADD', 'SUBTRACT', 'SET'].includes(cleanMode)) {
    return res.status(400).json({ error: 'Mode must be ADD, SUBTRACT, or SET.' });
  }

  const roundedInput = Number(numericAmount.toFixed(2));
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const basicPlayer = await findPlayer(client, player);
    if (!basicPlayer) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Player not found.' });
    }

    const { rows } = await client.query(
      'SELECT * FROM players WHERE id = $1 FOR UPDATE',
      [basicPlayer.id]
    );
    const currentPlayer = rows[0];
    const beforeBal = Number(currentPlayer.balance);
    let afterBal = beforeBal;
    let delta = 0;

    if (cleanMode === 'ADD') {
      afterBal = Number((beforeBal + roundedInput).toFixed(2));
      delta = roundedInput;
    } else if (cleanMode === 'SUBTRACT') {
      if (beforeBal < roundedInput) {
        await client.query('ROLLBACK');
        return res.status(400).json({
          error: `Cannot subtract ${formatBalance(roundedInput)}. Current balance is ${formatBalance(beforeBal)}.`
        });
      }
      afterBal = Number((beforeBal - roundedInput).toFixed(2));
      delta = roundedInput;
    } else if (cleanMode === 'SET') {
      afterBal = roundedInput;
      delta = Math.abs(Number((afterBal - beforeBal).toFixed(2)));
    }

    await client.query(
      'UPDATE players SET balance = $1, updated_at = NOW() WHERE id = $2',
      [afterBal, currentPlayer.id]
    );

    const refCode = `AGENT-${Date.now().toString().slice(-6)}`;
    await client.query(
      `INSERT INTO transactions (player_id, type, amount, balance_before, balance_after, reference_code, description)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        currentPlayer.id,
        `AGENT_${cleanMode}`,
        delta,
        beforeBal,
        afterBal,
        refCode,
        reason ? String(reason).slice(0, 220) : `Agent ${cleanMode} adjustment`
      ]
    );

    await client.query('COMMIT');

    res.json({
      message: 'Player balance updated.',
      player: {
        id: currentPlayer.id,
        username: currentPlayer.username,
        balance_before: formatBalance(beforeBal),
        balance_after: formatBalance(afterBal)
      }
    });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('POST /api/agent/adjust-balance error:', err);
    res.status(500).json({ error: 'Failed to adjust player balance.' });
  } finally {
    client.release();
  }
});

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'player.html'));
});

app.get('/player', (req, res) => {
  res.sendFile(path.join(__dirname, 'player.html'));
});

app.get('/agent', (req, res) => {
  res.sendFile(path.join(__dirname, 'agent.html'));
});

initDatabase()
  .then(() => {
    app.listen(PORT, () => {
      console.log(`Server running on port ${PORT}`);
    });
  })
  .catch((err) => {
    console.error('Startup failed due to database error:', err);
    process.exit(1);
  });
