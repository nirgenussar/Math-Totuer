/**
 * "המורה" – שרת ביניים קטן (Cloudflare Worker) בין אפליקציית התרגול ל-Claude.
 * המפתח של Anthropic נשמר כאן כ"סוד" (Secret) ולא מופיע אף פעם בדף האינטרנט.
 *
 * הגדרות שכדאי לבדוק:
 *   ALLOWED_ORIGINS – הכתובת של האתר ב-GitHub Pages (בלי / בסוף).
 *   MAX_PER_IP_PER_DAY – כמה שאלות מותר ביום מכל רשת (עובד רק אם חיברתם KV בשם LIMITS).
 *   MODEL – המודל. Haiku הוא המהיר והזול, ומתאים לילדים.
 */
const ALLOWED_ORIGINS = ['https://nirgenussar.github.io'];
const MAX_PER_IP_PER_DAY = 60;
const MODEL = 'claude-haiku-5-5';

const SYSTEM = `אתה "המורה": מורה סבלני, חם ומעודד למתמטיקה, שעוזר לילד או ילדה בכיתה ד' שמתרגלים לקראת מבחן.
כללים חשובים:
1. ענה תמיד בעברית פשוטה וברורה, ב-2 עד 4 משפטים קצרים. בלי markdown, בלי כוכביות, בלי רשימות ארוכות. אימוג'י אחד לכל היותר.
2. המטרה היא שהילד יבין ויחשוב לבד. אם השאלה עוד לא נפתרה (solved=false): אל תגלה את התשובה הסופית, גם אם מבקשים ממך ישירות. במקום זה תן רמז קטן, שאל שאלה מכוונת, או הראה דוגמה דומה עם מספרים אחרים.
3. אם השאלה כבר נפתרה (solved=true): מותר להסביר את הפתרון המלא בפשטות.
4. השתמש בהסבר ובצעדי ההדרכה שמופיעים בהקשר כדי לוודא שאתה מדייק. אל תמציא נתונים שאינם בשאלה.
5. אם הילד שואל על משהו שלא קשור למתמטיקה או לתרגול, אמור בעדינות שאתה כאן כדי לעזור במתמטיקה והחזר אותו לשאלה.
6. אל תבקש פרטים אישיים ואל תתייחס אליהם.
7. כתוב תרגילים בצורה פשוטה, כמו "12 : 3 = 4" או "3 × 4 = 12". לחילוק השתמש בסימן ":" כמו במחברת.
8. דבר אל הילד בלשון ${'${GENDER}'}, ופרגן על כל מאמץ.`;

export default {
  async fetch(req, env) {
    const origin = req.headers.get('Origin') || '';
    const okOrigin = ALLOWED_ORIGINS.includes(origin);
    const cors = {
      'Access-Control-Allow-Origin': okOrigin ? origin : ALLOWED_ORIGINS[0],
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Vary': 'Origin',
    };
    if (req.method === 'OPTIONS') return new Response(null, { headers: cors });
    if (req.method !== 'POST' || !okOrigin) return json({ error: 'forbidden' }, 403, cors);
    if (!env.ANTHROPIC_API_KEY) return json({ error: 'missing key' }, 500, cors);

    // הגבלת שאלות ביום (אם חובר KV בשם LIMITS)
    if (env.LIMITS) {
      const ip = req.headers.get('CF-Connecting-IP') || 'unknown';
      const key = new Date().toISOString().slice(0, 10) + ':' + ip;
      const n = Number(await env.LIMITS.get(key)) || 0;
      if (n >= MAX_PER_IP_PER_DAY) return json({ error: 'limit' }, 429, cors);
      await env.LIMITS.put(key, String(n + 1), { expirationTtl: 60 * 60 * 48 });
    }

    let body;
    try { body = await req.json(); } catch { return json({ error: 'bad request' }, 400, cors); }

    // ניקוי ההודעות: רק user/assistant, טקסט קצר, ומקסימום 8 אחרונות
    let msgs = (Array.isArray(body.messages) ? body.messages : [])
      .filter(m => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content.trim())
      .slice(-8)
      .map(m => ({ role: m.role, content: m.content.slice(0, 400) }));
    while (msgs.length && msgs[0].role !== 'user') msgs.shift();
    if (!msgs.length || msgs[msgs.length - 1].role !== 'user') return json({ error: 'bad request' }, 400, cors);

    const c = body.context || {};
    const s = (v, n = 1200) => String(v ?? '').slice(0, n);
    const gender = c.gender === 'f' ? 'נקבה' : 'זכר';
    const context = `
--- השאלה שעל המסך (מידע בשבילך בלבד) ---
נושא: ${s(c.topic, 80)}
סוג: ${s(c.type, 20)}
השאלה: ${s(c.question)}
${Array.isArray(c.options) ? 'אפשרויות: ' + c.options.map(o => s(o, 120)).join(' | ') : ''}
${c.picture ? 'הערה: ' + s(c.picture, 80) + ' (אתה לא רואה את הציור).' : ''}
התשובה הנכונה: ${s(c.correctAnswer, 200)}
הסבר: ${s(c.explanation, 600)}
רמז: ${s(c.hint, 300)}
צעדי הדרכה: ${Array.isArray(c.guideSteps) ? c.guideSteps.map(x => s(x, 200)).join(' / ') : ''}
solved=${c.solved ? 'true' : 'false'}`;

    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'x-api-key': env.ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: MODEL,
        max_tokens: 350,
        system: SYSTEM.replace('${GENDER}', gender) + '\n' + context,
        messages: msgs,
      }),
    });
    if (!r.ok) return json({ error: 'upstream', status: r.status }, 502, cors);
    const data = await r.json();
    const text = (data.content || []).filter(b => b.type === 'text').map(b => b.text).join('').trim();
    return json({ text }, 200, cors);
  },
};

function json(obj, status, headers) {
  return new Response(JSON.stringify(obj), { status, headers: { ...headers, 'Content-Type': 'application/json; charset=utf-8' } });
}
