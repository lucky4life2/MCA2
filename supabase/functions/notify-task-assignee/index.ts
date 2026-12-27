import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const CORS = {
  'Access-Control-Allow-Origin': 'https://minecraftclubofamerica.me',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

const SITE_URL = 'https://minecraftclubofamerica.me';
const FUNCTIONS_URL = 'https://hjaywokvgdzhvsoygctc.supabase.co/functions/v1';

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c]));
}
function json(body, status) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...CORS } });
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405);

  try {
    const SUPABASE_URL = Deno.env.get('SUPABASE_URL');
    const SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
    const ANON_KEY = Deno.env.get('SUPABASE_ANON_KEY');
    const RESEND_API_KEY = Deno.env.get('RESEND_API_KEY');
    if (!RESEND_API_KEY) return json({ error: 'Email delivery not configured.' }, 500);

    const authHeader = req.headers.get('Authorization');
    if (!authHeader) return json({ error: 'Unauthorized' }, 401);

    const userClient = createClient(SUPABASE_URL, ANON_KEY, { global: { headers: { Authorization: authHeader } } });
    const { data: { user }, error: userErr } = await userClient.auth.getUser();
    if (userErr || !user) return json({ error: 'Unauthorized' }, 401);

    // Only people who can assign tasks may trigger this email. Checked through
    // user_roles + roles.permissions only (never the legacy profiles.role).
    const { data: permOk } = await userClient.rpc('user_has_permission', { perm: 'can_manage_tasks' });
    if (permOk !== true) return json({ error: 'You do not have permission to assign tasks.' }, 403);

    let body;
    try { body = await req.json(); } catch { return json({ error: 'Invalid request body.' }, 400); }
    const taskId = String(body.task_id || '').trim();
    const assigneeId = String(body.user_id || '').trim();
    if (!taskId || !assigneeId) return json({ error: 'task_id and user_id are required.' }, 400);

    const adminClient = createClient(SUPABASE_URL, SERVICE_ROLE_KEY);

    const { data: link } = await adminClient
      .from('task_assignees')
      .select('task_id')
      .eq('task_id', taskId)
      .eq('user_id', assigneeId)
      .maybeSingle();
    if (!link) return json({ error: 'That user is not assigned to this task.' }, 404);

    const { data: task, error: taskErr } = await adminClient
      .from('tasks')
      .select('id, title, description, due_date, priority, is_draft, project_id')
      .eq('id', taskId)
      .single();
    if (taskErr || !task) return json({ error: 'Task not found.' }, 404);
    if (task.is_draft) return json({ ok: true, sent: false, reason: 'draft' }, 200);

    const { data: project } = await adminClient
      .from('task_projects')
      .select('name, is_draft')
      .eq('id', task.project_id)
      .maybeSingle();
    if (project?.is_draft) return json({ ok: true, sent: false, reason: 'draft_project' }, 200);

    const { data: assignee, error: assigneeErr } = await adminClient
      .from('profiles')
      .select('id, email, email_access_revoked, task_email_opt_in, account_status, display_name, username, email_unsub_token')
      .eq('id', assigneeId)
      .single();
    if (assigneeErr || !assignee) return json({ error: 'Assignee not found.' }, 404);

    if (assignee.id === user.id) return json({ ok: true, sent: false, reason: 'self_assigned' }, 200);
    if (!assignee.task_email_opt_in) return json({ ok: true, sent: false, reason: 'opted_out' }, 200);
    if (!assignee.email || assignee.email_access_revoked) return json({ ok: true, sent: false, reason: 'no_email' }, 200);
    if (assignee.account_status && assignee.account_status !== 'active') {
      return json({ ok: true, sent: false, reason: 'inactive_account' }, 200);
    }

    // Sender name comes from profiles, not user_metadata (which any user can
    // rewrite via auth.updateUser).
    const { data: assigner } = await adminClient
      .from('profiles').select('display_name, username').eq('id', user.id).maybeSingle();
    const assignerName = assigner?.display_name || assigner?.username || 'MCA Staff';
    const taskUrl = `${SITE_URL}/tasks.html?task=${encodeURIComponent(task.id)}`;
    const unsubUrl = `${SITE_URL}/unsubscribe.html?uid=${encodeURIComponent(assignee.id)}&token=${encodeURIComponent(assignee.email_unsub_token)}&scope=tasks`;
    const unsubApiUrl = `${FUNCTIONS_URL}/unsubscribe?uid=${encodeURIComponent(assignee.id)}&token=${encodeURIComponent(assignee.email_unsub_token)}&scope=tasks`;
    const greetingName = assignee.display_name || assignee.username || '';
    const rawDesc = (task.description || '').replace(/\s+/g, ' ').trim();
    const desc = rawDesc.length > 300 ? rawDesc.slice(0, 300).replace(/\s\S*$/, '') + '…' : rawDesc;
    const dueText = task.due_date
      ? new Date(task.due_date + 'T00:00:00Z').toLocaleDateString('en-US', { timeZone: 'UTC', month: 'long', day: 'numeric', year: 'numeric' })
      : '';

    const details = [
      project?.name ? ['Project', project.name] : null,
      dueText ? ['Due', dueText] : null,
      task.priority ? ['Priority', String(task.priority)] : null,
    ].filter(Boolean);

    const subject = `New task assigned to you: ${task.title}`;
    const html = `
      <div style="font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif;max-width:560px;margin:0 auto;color:#1a1a1a;">
        <p style="font-size:12px;letter-spacing:1px;text-transform:uppercase;color:#888;margin:0 0 6px;">Task assigned</p>
        <h1 style="font-size:22px;line-height:1.3;margin:0 0 12px;">${escapeHtml(task.title)}</h1>
        <p style="font-size:15px;line-height:1.6;margin:0 0 16px;">${greetingName ? escapeHtml(greetingName) + ', ' : ''}${escapeHtml(assignerName)} assigned this task to you.</p>
        ${desc ? `<p style="font-size:15px;line-height:1.6;margin:0 0 16px;">${escapeHtml(desc)}</p>` : ''}
        ${details.length ? `<table style="font-size:14px;line-height:1.6;margin:0 0 20px;border-collapse:collapse;">${
          details.map(([k, v]) => `<tr><td style="padding:2px 12px 2px 0;color:#666;">${escapeHtml(k)}</td><td style="padding:2px 0;font-weight:600;">${escapeHtml(v)}</td></tr>`).join('')
        }</table>` : ''}
        <a href="${taskUrl}" style="display:inline-block;background:#1d4ed8;color:#fff;text-decoration:none;padding:10px 20px;border-radius:6px;font-size:14px;font-weight:600;">Open the task</a>
        <p style="font-size:12px;color:#999;margin-top:32px;border-top:1px solid #eee;padding-top:16px;">
          You're receiving this because task assignment emails are turned on for your MCA account.
          <a href="${unsubUrl}" style="color:#999;">Unsubscribe</a> or
          <a href="${SITE_URL}/account.html" style="color:#999;">manage your notification preferences</a>.
        </p>
      </div>`;

    const resendRes = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: 'MCA <noreply@minecraftclubofamerica.me>',
        to: [assignee.email],
        reply_to: 'minecraftclubofamerica@gmail.com',
        subject,
        html,
        headers: {
          'List-Unsubscribe': `<${unsubApiUrl}>`,
          'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
        },
      }),
    });
    if (!resendRes.ok) {
      console.error('notify-task-assignee resend', resendRes.status, await resendRes.text());
      return json({ error: 'Email failed to send.' }, 502);
    }

    return json({ ok: true, sent: true }, 200);
  } catch (e) {
    console.error('notify-task-assignee', e);
    return json({ error: 'Something went wrong.' }, 500);
  }
});
