require('dotenv').config();
const express = require('express');
const path = require('path');
const { createClient } = require('@supabase/supabase-js');

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// ---------- Supabase 客户端 ----------
const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY;

if (!SUPABASE_URL || !SUPABASE_ANON_KEY) {
  console.error(
    '[配置错误] 缺少 SUPABASE_URL 或 SUPABASE_ANON_KEY，请复制 .env.example 为 .env 并填入真实值。'
  );
}

let supabase = null;
let clientInitError = null;

if (SUPABASE_URL && SUPABASE_ANON_KEY) {
  try {
    supabase = createClient(SUPABASE_URL, SUPABASE_ANON_KEY);
  } catch (error) {
    clientInitError = error;
    console.error('[Supabase 客户端创建失败]', error);
  }
}

const PRIORITIES = ['high', 'medium', 'low'];

// 只取主机名用于诊断输出，避免泄漏密钥与完整地址
function safeHost(url) {
  try {
    return new URL(url).host;
  } catch (error) {
    return `无法解析为合法 URL（长度 ${String(url).length}）`;
  }
}

// 把任意错误对象压成一行可读文本，用于诊断
function describe(error) {
  if (!error) return '未知错误';
  const parts = [];
  if (error.code) parts.push(`code=${error.code}`);
  if (error.message) parts.push(error.message);
  const cause = error.cause;
  if (cause) {
    const causeCode = cause.code || cause.errno;
    if (causeCode) parts.push(`cause=${causeCode}`);
    if (cause.message) parts.push(cause.message);
  }
  return parts.join(' | ').slice(0, 300) || String(error);
}

// 网络层失败：Node 的 fetch 报 "fetch failed"，浏览器报 "Failed to fetch"
function isNetworkError(error) {
  const msg = String((error && error.message) || '');
  const cause = error && error.cause;
  const causeCode = String((cause && (cause.code || cause.errno)) || '');
  const full = `${msg} ${causeCode}`;
  return [
    'fetch failed',
    'Failed to fetch',
    'ENOTFOUND',
    'EAI_AGAIN',
    'ECONNREFUSED',
    'ECONNRESET',
    'ETIMEDOUT',
    'UND_ERR',
    'certificate',
  ].some((token) => full.includes(token));
}

// 数据库行 -> 前端任务对象
function mapTask(row) {
  return {
    id: row.id,
    title: row.title,
    priority: row.priority,
    completed: row.completed,
    createdAt: row.created_at,
  };
}

// 统一错误处理：把 Supabase 常见错误转成清晰的中文提示，并保留可诊断的原始原因
function handleError(res, error, context) {
  const code = error && error.code;
  const msg = (error && error.message) || '';
  const detail = describe(error);

  if (code === '42P01' || msg.includes('does not exist')) {
    return res.status(400).json({
      error: {
        message: '任务表不存在，请先在 Supabase SQL Editor 中执行 supabase/schema.sql',
        detail,
      },
    });
  }
  if (code === '42501' || msg.includes('permission denied') || msg.includes('new row violates')) {
    return res.status(400).json({
      error: {
        message: '数据库权限不足，请检查 Supabase RLS 策略配置（schema.sql）',
        detail,
      },
    });
  }
  if (code === 'PGRST301' || msg.includes('invalid JWT') || msg.includes('API key')) {
    return res.status(400).json({
      error: {
        message: 'Supabase API Key 无效，请检查 SUPABASE_ANON_KEY 配置',
        detail,
      },
    });
  }
  if (isNetworkError(error)) {
    return res.status(502).json({
      error: {
        message: `服务端连接不上 Supabase（${detail}），请检查 SUPABASE_URL 以及项目是否被暂停`,
        detail,
      },
    });
  }

  console.error(`[${context}]`, error);
  return res.status(500).json({
    error: {
      message: `${context}失败：${detail}`,
      detail,
    },
  });
}

function requireSupabase(res) {
  if (!supabase) {
    const reason = clientInitError
      ? `Supabase 客户端创建失败：${describe(clientInitError)}`
      : 'Supabase 未配置：SUPABASE_URL 或 SUPABASE_ANON_KEY 缺失';
    res.status(500).json({ error: { message: `${reason}。可在 Vercel 环境变量中检查后重新部署` } });
    return null;
  }
  return supabase;
}

// ---------- 自检接口 ----------

// 一次性暴露环境变量、网络连通性与表结构三层的真实状态
app.get('/api/health', async (req, res) => {
  const result = {
    ok: false,
    time: new Date().toISOString(),
    runtime: {
      node: process.version,
      region: process.env.VERCEL_REGION || '(非 Vercel 环境)',
      env: process.env.VERCEL_ENV || process.env.NODE_ENV || '(未设置)',
    },
    config: {
      SUPABASE_URL: SUPABASE_URL ? `已配置，主机 ${safeHost(SUPABASE_URL)}` : '缺失',
      SUPABASE_ANON_KEY: SUPABASE_ANON_KEY
        ? `已配置，前缀 ${SUPABASE_ANON_KEY.slice(0, 8)}…，长度 ${SUPABASE_ANON_KEY.length}`
        : '缺失',
    },
    client: clientInitError ? `创建失败：${describe(clientInitError)}` : supabase ? '创建成功' : '未创建',
    database: null,
    hint: '',
  };

  if (!supabase) {
    result.hint = '服务端没有拿到有效的 Supabase 配置，请到 Vercel 项目设置的 Environment Variables 检查这两条变量，改完必须 Redeploy。';
    return res.status(500).json(result);
  }

  const startedAt = Date.now();
  try {
    // 探测本身加超时保护，避免 Serverless 函数被拖到超时限制
    const probe = supabase.from('tasks').select('id', { count: 'exact', head: true });
    const timeout = new Promise((_, reject) => {
      setTimeout(() => reject(new Error('探测超时（8 秒内无响应）')), 8000);
    });
    const { count, error } = await Promise.race([probe, timeout]);

    result.latencyMs = Date.now() - startedAt;

    if (error) {
      const network = isNetworkError(error);
      result.database = { reachable: !network, error: describe(error) };
      const code = error.code || '';
      if (network) {
        result.hint =
          '从服务端到 Supabase 的网络不通：可能是 SUPABASE_URL 写错，或 Supabase 项目已被暂停（免费版长期不访问会自动 Paused）。请先登录 Supabase 看项目是否处于 Paused 状态。';
      } else if (code === '42P01') {
        result.hint = '数据库能连上，但 tasks 表不存在：请到 Supabase SQL Editor 执行 supabase/schema.sql。';
      } else if (code === '42501' || String(error.message).includes('permission denied')) {
        result.hint = '数据库能连上，但 RLS 策略拦住了请求：请执行 schema.sql 里的四条 anon 策略。';
      } else if (code === 'PGRST301' || String(error.message).includes('API key')) {
        result.hint = '数据库能连上，但 API Key 无效：请核对 SUPABASE_ANON_KEY，注意不要复制到多余空格。';
      } else {
        result.hint = '请求已到达数据库但返回了未预期的错误，请查看 database.error 原文。';
      }
      return res.status(network ? 502 : 500).json(result);
    }

    result.ok = true;
    result.database = { reachable: true, table: 'tasks', rows: count };
    result.hint = '一切正常：配置、网络和表结构均可用。';
    return res.json(result);
  } catch (error) {
    result.latencyMs = Date.now() - startedAt;
    result.database = { reachable: false, error: describe(error) };
    if (String(error.message).includes('探测超时')) {
      result.hint =
        'Supabase 在 8 秒内没有任何响应：通常说明域名无法解析或项目已被暂停。请先登录 Supabase 确认项目状态，再核对 SUPABASE_URL。';
    } else if (isNetworkError(error)) {
      result.hint =
        '从 Vercel 到 Supabase 的网络不通：可能是 SUPABASE_URL 写错、项目已被暂停（Supabase 免费版长期不访问会自动 Paused），或 DNS 解析失败。请先登录 Supabase 看项目是否处于 Paused 状态。';
    } else {
      result.hint = '数据库访问抛出异常，请查看 database.error 原文。';
    }
    return res.status(502).json(result);
  }
});

// ---------- API 路由 ----------

// 获取任务列表（按创建时间倒序，可按优先级筛选）
app.get('/api/tasks', async (req, res) => {
  const { priority } = req.query;
  const client = requireSupabase(res);
  if (!client) return;
  try {
    let query = client
      .from('tasks')
      .select('*')
      .order('created_at', { ascending: false });

    if (priority && PRIORITIES.includes(priority)) {
      query = query.eq('priority', priority);
    }

    const { data, error } = await query;
    if (error) return handleError(res, error, '查询任务');
    res.json({ items: (data || []).map(mapTask) });
  } catch (error) {
    handleError(res, error, '查询任务');
  }
});

// 创建任务
app.post('/api/tasks', async (req, res) => {
  const client = requireSupabase(res);
  if (!client) return;

  const title = typeof req.body.title === 'string' ? req.body.title.trim() : '';
  const priority = req.body.priority || 'medium';

  if (!title) {
    return res.status(400).json({ error: { message: '任务标题不能为空' } });
  }
  if (title.length > 255) {
    return res.status(400).json({ error: { message: '任务标题不能超过 255 个字符' } });
  }
  if (!PRIORITIES.includes(priority)) {
    return res.status(400).json({ error: { message: '优先级无效' } });
  }

  try {
    const { data, error } = await client
      .from('tasks')
      .insert({ title, priority })
      .select()
      .single();
    if (error) return handleError(res, error, '创建任务');
    res.status(201).json(mapTask(data));
  } catch (error) {
    handleError(res, error, '创建任务');
  }
});

// 切换完成状态
app.patch('/api/tasks/:id/toggle', async (req, res) => {
  const client = requireSupabase(res);
  if (!client) return;

  const { id } = req.params;
  try {
    const { data: existing, error: fetchError } = await client
      .from('tasks')
      .select('completed')
      .eq('id', id)
      .single();

    if (fetchError) {
      if (fetchError.code === 'PGRST116' || (fetchError.message || '').includes('0 rows')) {
        return res.status(404).json({ error: { message: '任务不存在' } });
      }
      return handleError(res, fetchError, '查询任务');
    }

    const { data, error } = await client
      .from('tasks')
      .update({ completed: !existing.completed })
      .eq('id', id)
      .select()
      .single();

    if (error) return handleError(res, error, '更新任务状态');
    res.json(mapTask(data));
  } catch (error) {
    handleError(res, error, '更新任务状态');
  }
});

// 删除任务
app.delete('/api/tasks/:id', async (req, res) => {
  const client = requireSupabase(res);
  if (!client) return;

  const { id } = req.params;
  try {
    const { error, count } = await client
      .from('tasks')
      .delete({ count: 'exact' })
      .eq('id', id);

    if (error) return handleError(res, error, '删除任务');
    if (count === 0) {
      return res.status(404).json({ error: { message: '任务不存在' } });
    }
    res.json({ success: true });
  } catch (error) {
    handleError(res, error, '删除任务');
  }
});

// 前端单页应用托管（非 API 路径都返回 index.html）
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

module.exports = app;
