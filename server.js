require('dotenv').config();
const express = require('express');
const cors = require('cors');
const { createClient } = require('@supabase/supabase-js');

const app = express();
app.use(cors());
app.use(express.json({ limit: '15mb' }));

const PORT = Number(process.env.PORT || 3000);
const SUPABASE_URL = process.env.SUPABASE_URL || 'https://rllotlddwnagjcrryqxd.supabase.co';
const SUPABASE_SERVICE_ROLE_KEY =
  process.env.SUPABASE_SERVICE_ROLE_KEY ||
  process.env.SUPABASE_SECRET_KEY ||
  'sb_secret_NhFcmSU6_XOFifhxwlvPIg_9f0Vo1mB';

const TECH_BOT_TOKEN =
  process.env.TECH_BOT_TOKEN || '9262383538:AAECFUWtMHdOf3YwjTSFkPjjq8kViAN_KhQ';
const ADMIN_BOT_TOKEN =
  process.env.ADMIN_BOT_TOKEN || '9175177335:AAF8VJSo9ViTivxZcZJqBGwkJD-whMAefKc';
const ADMIN_CHAT_ID = String(process.env.ADMIN_CHAT_ID || '6602806241');

const COMMISSION_RATE = 0.16;
const DEFAULT_CASH_NUMBER = '01102222759';
const DEFAULT_DEBT_LIMIT = 500;

const sb = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false }
});

async function tgCall(token, method, payload = {}) {
  const resp = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  const data = await resp.json();
  if (!data.ok) {
    throw new Error(`Telegram ${method} failed: ${data.description || 'Unknown error'}`);
  }
  return data.result;
}

function sendTechMsg(chatId, text, replyMarkup = null) {
  const body = { chat_id: chatId, text, parse_mode: 'HTML' };
  if (replyMarkup) body.reply_markup = replyMarkup;
  return tgCall(TECH_BOT_TOKEN, 'sendMessage', body);
}

function sendAdminMsg(text, replyMarkup = null, chatId = ADMIN_CHAT_ID) {
  const body = { chat_id: chatId, text, parse_mode: 'HTML' };
  if (replyMarkup) body.reply_markup = replyMarkup;
  return tgCall(ADMIN_BOT_TOKEN, 'sendMessage', body);
}

function answerCallback(token, callbackQueryId, text = '', showAlert = false) {
  return tgCall(token, 'answerCallbackQuery', {
    callback_query_id: callbackQueryId,
    text,
    show_alert: showAlert
  }).catch(() => {});
}

async function safeUpdateOrder(orderId, patch) {
  const { data, error } = await sb
    .from('orders')
    .update(patch)
    .eq('id', orderId)
    .select()
    .single();

  if (error) {
    console.error(`[ORDER_UPDATE_ERR] #${orderId}:`, error.message, patch);
    throw new Error(error.message);
  }
  console.log(`[ORDER_UPDATED] #${orderId} -> ${patch.status || 'updated'}`);
  return data;
}

async function getAppSettings() {
  try {
    const { data, error } = await sb.from('settings').select('*').limit(1);
    if (!error && data && data.length > 0) {
      const row = data[0];
      return {
        id: row.id,
        cashNumber: row.cash_number || row.vodafone_cash || DEFAULT_CASH_NUMBER,
        debtLimit: Number(row.debt_limit ?? DEFAULT_DEBT_LIMIT)
      };
    }
  } catch (_) {}
  return { id: null, cashNumber: DEFAULT_CASH_NUMBER, debtLimit: DEFAULT_DEBT_LIMIT };
}

async function updateAppSettings(patch) {
  const current = await getAppSettings();
  const payload = {
    cash_number: patch.cashNumber ?? current.cashNumber,
    debt_limit: patch.debtLimit ?? current.debtLimit
  };
  if (current.id) {
    await sb.from('settings').update(payload).eq('id', current.id);
  } else {
    await sb.from('settings').insert(payload);
  }
  return getAppSettings();
}

async function getAllTechnicians() {
  const { data, error } = await sb.from('technicians').select('*').order('name', { ascending: true });
  if (error) return [];
  return data || [];
}

async function getTechnicianByChatId(chatId) {
  const numId = Number(chatId);
  const { data } = await sb
    .from('technicians')
    .select('*')
    .eq('chat_id', Number.isNaN(numId) ? chatId : numId)
    .limit(1);
  return data && data.length > 0 ? data[0] : null;
}

function isAdmin(chatId) {
  return String(chatId) === String(ADMIN_CHAT_ID);
}

const dispatchingOrders = new Set();

async function dispatchOrderToTechnicians(order) {
  if (!order || !order.id || dispatchingOrders.has(order.id)) return false;
  dispatchingOrders.add(order.id);

  try {
    const { data: freshOrder } = await sb.from('orders').select('*').eq('id', order.id).single();
    if (!freshOrder || freshOrder.status !== 'PENDING') return false;

    const { data: techs, error } = await sb
      .from('technicians')
      .select('*')
      .eq('specialty', freshOrder.service_type);

    if (error) {
      console.error('[TECH_QUERY_ERR]', error.message);
      return false;
    }

    const eligibleTechs = (techs || []).filter(
      (t) => (t.active === undefined || t.active === true) && !t.suspended && t.chat_id
    );

    const shortId = String(freshOrder.id).slice(0, 6).toUpperCase();
    const text =
      `🛠️ <b>طلب صيانة جديد في رشيد — صلّح</b>\n` +
      `🆔 رقم الطلب: <code>#${shortId}</code>\n` +
      `🔧 التخصص: <b>${freshOrder.service_type}</b>\n` +
      `👤 العميل: ${freshOrder.customer_name || 'عميل'}\n` +
      `📞 الهاتف: <code>${freshOrder.customer_phone || '-'}</code>\n` +
      `📍 العنوان: ${freshOrder.address || 'رشيد'}\n` +
      `📝 وصف العطل: ${freshOrder.description || '-'}`;

    const keyboard = {
      inline_keyboard: [[
        { text: '✅ قبول الطلب', callback_data: `tech_accept:${freshOrder.id}` },
        { text: '❌ اعتذار', callback_data: `tech_decline:${freshOrder.id}` }
      ]]
    };

    let sentCount = 0;
    for (const tech of eligibleTechs) {
      try {
        if (freshOrder.image_url && String(freshOrder.image_url).startsWith('http')) {
          await tgCall(TECH_BOT_TOKEN, 'sendPhoto', {
            chat_id: tech.chat_id,
            photo: freshOrder.image_url,
            caption: text,
            parse_mode: 'HTML',
            reply_markup: keyboard
          });
        } else {
          await sendTechMsg(tech.chat_id, text, keyboard);
        }
        sentCount++;
      } catch (err) {
        console.warn(`فشل الإرسال للفني ${tech.chat_id}:`, err.message);
      }
    }

    await sb.from('orders').update({ dispatched_to_bot: true }).eq('id', freshOrder.id);

    if (sentCount === 0) {
      await sendAdminMsg(
        `⚠️ <b>تنبيه: طلب صيانة بدون فني متاح!</b>\n` +
        `🆔 رقم الطلب: <code>#${shortId}</code>\n` +
        `🔧 التخصص: <b>${freshOrder.service_type}</b>\n` +
        `📍 العنوان: ${freshOrder.address || 'رشيد'}`
      );
    }

    return true;
  } finally {
    dispatchingOrders.delete(order.id);
  }
}

async function pollPendingOrders() {
  try {
    const { data, error } = await sb
      .from('orders')
      .select('*')
      .eq('status', 'PENDING')
      .eq('dispatched_to_bot', false)
      .order('created_at', { ascending: true })
      .limit(20);

    if (error || !data || !data.length) return;
    for (const order of data) {
      await dispatchOrderToTechnicians(order);
    }
  } catch (err) {
    console.error('خطأ في فحص الطلبات المعلقة:', err.message);
  }
}

app.get('/health', (_req, res) => {
  res.json({ ok: true, service: 'salh-backend', city: 'Rashid' });
});

app.post('/api/dispatch-order', async (req, res) => {
  try {
    const { orderId, order } = req.body || {};
    let targetOrder = order;
    if (!targetOrder && orderId) {
      const { data } = await sb.from('orders').select('*').eq('id', orderId).single();
      targetOrder = data;
    }
    if (!targetOrder) return res.status(404).json({ ok: false, error: 'Order not found' });
    await dispatchOrderToTechnicians(targetOrder);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/ad-order', async (req, res) => {
  try {
    const { orderId, productTitle, productPrice, customerName, customerPhone, customerAddress, notes } = req.body || {};
    const text =
      `🛒 <b>طلب شراء منتج إعلاني — صلّح</b>\n` +
      (orderId ? `🆔 رقم الطلب: <code>${orderId}</code>\n` : '') +
      `📦 المنتج: <b>${productTitle || '-'}</b>\n` +
      `💰 السعر: <b>${productPrice ?? 0} ج.م</b>\n` +
      `👤 العميل: ${customerName || '-'}\n` +
      `📞 الهاتف: <code>${customerPhone || '-'}</code>\n` +
      `📍 العنوان: ${customerAddress || '-'}` +
      (notes ? `\n📝 ملاحظات: ${notes}` : '');

    await sendAdminMsg(text);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/invoice-dispute', async (req, res) => {
  try {
    const { orderId, customerName, customerPhone, technicianName, technicianId, servicePrice, totalAmount, notes } = req.body || {};
    const shortId = String(orderId || '').slice(0, 6).toUpperCase();
    const text =
      `🚨 <b>بلاغ مشكلة في الفاتورة — صلّح</b>\n` +
      `🆔 رقم الطلب: <code>#${shortId}</code>\n` +
      `👤 العميل: ${customerName || '-'} (<code>${customerPhone || '-'}</code>)\n` +
      `👷 الفني: ${technicianName || '-'} (ID: <code>${technicianId || '-'}</code>)\n` +
      `💵 قيمة الخدمة: ${servicePrice ?? '-'} ج.م | الإجمالي: ${totalAmount ?? '-'} ج.م\n` +
      `📝 التفاصيل: ${notes || 'غير مذكور'}`;

    await sendAdminMsg(text);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

const techPendingInvoice = new Map();
const adminWizard = new Map(); // adminChatId -> { flow, step, data }

function buildTechActionKeyboard(orderId) {
  return {
    inline_keyboard: [
      [
        { text: '🚗 في الطريق', callback_data: `tech_way:${orderId}` },
        { text: '📍 وصلت للعميل', callback_data: `tech_arrived:${orderId}` }
      ],
      [
        { text: '🧾 إنهاء ورفع الفاتورة', callback_data: `tech_finish:${orderId}` },
        { text: '🚫 اعتذار عن الطلب', callback_data: `tech_decline:${orderId}` }
      ]
    ]
  };
}

function buildAdminPanelKeyboard() {
  return {
    inline_keyboard: [
      [
        { text: '➕ إضافة فني', callback_data: 'adm_add_tech' },
        { text: '👷 قائمة الفنيين والديون', callback_data: 'adm_list_techs' }
      ],
      [
        { text: '💸 تصفية دين فني', callback_data: 'adm_clear_debt' },
        { text: '⏯️ إيقاف / تشغيل فني', callback_data: 'adm_toggle_tech' }
      ],
      [
        { text: '📋 أحدث الطلبات', callback_data: 'adm_recent_orders' },
        { text: '⭐ تحديد تقييم فني', callback_data: 'adm_set_rating' }
      ],
      [
        { text: '🛍️ إدارة المنتجات الإعلانية', callback_data: 'adm_list_ads' },
        { text: '➕ إضافة منتج إعلاني', callback_data: 'adm_add_ad' }
      ],
      [
        { text: '📱 تغيير رقم الكاش', callback_data: 'adm_change_cash' },
        { text: '💳 تغيير حد الدين', callback_data: 'adm_change_debt_limit' }
      ]
    ]
  };
}

function buildTechniciansPickerKeyboard(techs, prefix, formatExtra = null) {
  const rows = techs.map((t) => {
    const extra = typeof formatExtra === 'function' ? ` (${formatExtra(t)})` : '';
    return [{
      text: `👷 ${t.name} — ${t.specialty}${extra}`,
      callback_data: `${prefix}:${t.chat_id}`
    }];
  });
  rows.push([{ text: '🔙 إلغاء والعودة للقائمة', callback_data: 'adm_cancel_wizard' }]);
  return { inline_keyboard: rows };
}

async function handleTechMessage(msg) {
  const chatId = msg.chat.id;
  const text = (msg.text || '').trim();
  const settings = await getAppSettings();
  const tech = await getTechnicianByChatId(chatId);

  if (Array.isArray(msg.photo) && msg.photo.length > 0) {
    if (!tech) return sendTechMsg(chatId, `⚠️ حسابك غير مسجل في نظام صلّح.\n🆔 معرفك: <code>${chatId}</code>`);
    const bestPhoto = msg.photo[msg.photo.length - 1];
    const caption =
      `💳 <b>إيصال تحويل مالي من فني — صلّح</b>\n` +
      `👷 الفني: <b>${tech.name}</b> (${tech.specialty})\n` +
      `🆔 Chat ID: <code>${chatId}</code>\n` +
      `💰 المديونية الحالية: <b>${Number(tech.debt || 0).toFixed(2)} ج.م</b>` +
      (msg.caption ? `\n📝 ملاحظة الفني: ${msg.caption}` : '');

    await tgCall(ADMIN_BOT_TOKEN, 'sendPhoto', {
      chat_id: ADMIN_CHAT_ID,
      photo: bestPhoto.file_id,
      caption,
      parse_mode: 'HTML',
      reply_markup: {
        inline_keyboard: [[
          { text: '✅ تأكيد وتصفير المديونية', callback_data: `adm_pay_ok:${chatId}` },
          { text: '❌ رفض الإيصال', callback_data: `adm_pay_no:${chatId}` }
        ]]
      }
    });

    return sendTechMsg(chatId, '✅ تم إرسال صورة الإيصال إلى الإدارة للمراجعة وتصفير المديونية.');
  }

  if (!text) return;

  if (techPendingInvoice.has(chatId)) {
    const orderId = techPendingInvoice.get(chatId);
    const servicePrice = Number(text.replace(/[^\d.]/g, ''));
    if (!servicePrice || servicePrice <= 0) {
      return sendTechMsg(chatId, '⚠️ يرجى إدخال رقم صحيح لقيمة الخدمة بالجنيه (مثال: <code>250</code>).');
    }

    techPendingInvoice.delete(chatId);
    const commission = Number((servicePrice * COMMISSION_RATE).toFixed(2));
    const totalAmount = Number((servicePrice + commission).toFixed(2));

    try {
      await safeUpdateOrder(orderId, {
        status: 'COMPLETED',
        service_price: servicePrice,
        commission_amount: commission,
        total_amount: totalAmount,
        invoice_confirmed: false
      });
    } catch (ordErr) {
      return sendTechMsg(chatId, '❌ تعذر حفظ الفاتورة في قاعدة البيانات: ' + ordErr.message);
    }

    const currentDebt = Number(tech?.debt || 0);
    const newDebt = Number((currentDebt + commission).toFixed(2));
    const shouldSuspend = newDebt >= settings.debtLimit;

    await sb
      .from('technicians')
      .update({ debt: newDebt, suspended: shouldSuspend ? true : Boolean(tech?.suspended) })
      .eq('chat_id', chatId);

    const shortId = String(orderId).slice(0, 6).toUpperCase();
    let reply =
      `🧾 <b>تم إصدار الفاتورة بنجاح — طلب #${shortId}</b>\n` +
      `💵 قيمة الخدمة: <b>${servicePrice} ج.م</b>\n` +
      `📊 رسوم التطبيق (16%): <b>${commission} ج.م</b>\n` +
      `💰 الإجمالي للعميل: <b>${totalAmount} ج.م</b>\n` +
      `💳 مديونيتك الحالية: <b>${newDebt} ج.م</b>`;

    if (shouldSuspend) {
      reply += `\n\n🚨 <b>تنبيه:</b> تم إيقاف استقبال الطلبات تلقائياً لبلوغ حد المديونية (${settings.debtLimit} ج.م).\n📱 رقم اتصالات كاش للتحويل: <code>${settings.cashNumber}</code>`;
    }

    return sendTechMsg(chatId, reply);
  }

  if (text === '/start') {
    if (!tech) {
      return sendTechMsg(
        chatId,
        `👋 <b>أهلاً بك في بوت فنيي صلّح (رشيد)</b>\n` +
        `⏳ حسابك غير مفعّل بعد.\n` +
        `🆔 معرف الشات الخاص بك (Chat ID): <code>${chatId}</code>\n` +
        `📩 أرسل هذا المعرف للإدارة لتفعيل حسابك.`
      );
    }
    return sendTechMsg(
      chatId,
      `👷 <b>بيانات الفني — صلّح (رشيد)</b>\n` +
      `👤 الاسم: <b>${tech.name}</b>\n` +
      `🔧 التخصص: <b>${tech.specialty}</b>\n` +
      `📡 الحالة: ${tech.suspended ? '🔴 موقوف مؤقتاً' : (tech.active === false ? '⚪ غير نشط' : '🟢 نشط')}\n` +
      `💳 المديونية الحالية: <b>${Number(tech.debt || 0).toFixed(2)} ج.م</b>\n` +
      `⭐ التقييم الثابت: <b>${tech.fixed_rating ?? 4.8}</b>\n\n` +
      `💡 للاستعلام عن الرصيد ورقم التحويل استخدم /balance`
    );
  }

  if (text === '/balance') {
    if (!tech) return sendTechMsg(chatId, `⚠️ حسابك غير مسجل. Chat ID: <code>${chatId}</code>`);
    return sendTechMsg(
      chatId,
      `💳 <b>المديونية والتحويل — صلّح</b>\n` +
      `👷 الفني: <b>${tech.name}</b>\n` +
      `💰 المديونية المستحقة (16%): <b>${Number(tech.debt || 0).toFixed(2)} ج.م</b>\n` +
      `🚨 حد المديونية: <b>${settings.debtLimit} ج.م</b>\n` +
      `📱 رقم اتصالات كاش: <code>${settings.cashNumber}</code>\n\n` +
      `📸 بعد التحويل أرسل صورة الإيصال هنا في المحادثة.`
    );
  }
}

async function handleTechCallback(cbq) {
  const chatId = cbq.from.id;
  const data = cbq.data || '';
  const tech = await getTechnicianByChatId(chatId);

  if (!tech) return answerCallback(TECH_BOT_TOKEN, cbq.id, '⚠️ حسابك غير مفعّل لدى الإدارة', true);

  const [action, orderId] = data.split(':');
  if (!orderId) return answerCallback(TECH_BOT_TOKEN, cbq.id, 'بيانات الطلب غير مكتملة');

  const { data: order } = await sb.from('orders').select('*').eq('id', orderId).single();
  if (!order) return answerCallback(TECH_BOT_TOKEN, cbq.id, '❌ الطلب غير موجود', true);

  const shortId = String(order.id).slice(0, 6).toUpperCase();

  if (action === 'tech_accept') {
    if (tech.suspended || tech.active === false) {
      return answerCallback(TECH_BOT_TOKEN, cbq.id, '🔴 حسابك موقوف أو غير نشط حالياً', true);
    }
    if (order.status !== 'PENDING') {
      return answerCallback(TECH_BOT_TOKEN, cbq.id, '⚠️ تم قبول هذا الطلب مسبقاً أو إغلاقه', true);
    }

    try {
      const updated = await safeUpdateOrder(orderId, {
        status: 'ACCEPTED',
        technician_id: String(tech.chat_id),
        technician_name: tech.name,
        technician_phone: tech.phone || ''
      });
      if (!updated) return answerCallback(TECH_BOT_TOKEN, cbq.id, 'سبقك فني آخر لقبول الطلب', true);
    } catch (err) {
      return answerCallback(TECH_BOT_TOKEN, cbq.id, 'خطأ: ' + err.message, true);
    }

    await answerCallback(TECH_BOT_TOKEN, cbq.id, '✅ تم قبول الطلب وتعيينه لك');
    return sendTechMsg(
      chatId,
      `✅ <b>تم تثبيت الطلب #${shortId} باسمك</b>\n` +
      `👤 العميل: <b>${order.customer_name || '-'}</b>\n` +
      `📞 الهاتف: <code>${order.customer_phone || '-'}</code>\n` +
      `📍 العنوان: ${order.address || 'رشيد'}\n` +
      `📝 الوصف: ${order.description || '-'}`,
      buildTechActionKeyboard(orderId)
    );
  }

  if (action === 'tech_decline') {
    if (String(order.technician_id) === String(chatId) && ['ACCEPTED', 'ON_THE_WAY'].includes(order.status)) {
      await safeUpdateOrder(orderId, {
        status: 'PENDING',
        technician_id: null,
        technician_name: null,
        technician_phone: null,
        dispatched_to_bot: false
      });
      await answerCallback(TECH_BOT_TOKEN, cbq.id, '🔄 تم الاعتذار وإعادة الطلب للانتظار');
      await sendTechMsg(chatId, `🔄 تم إلغاء إسناد الطلب <code>#${shortId}</code> وإعادته للتوزيع على الفنيين.`);
      await pollPendingOrders();
      return;
    }
    await answerCallback(TECH_BOT_TOKEN, cbq.id, 'تم تسجيل اعتذارك عن هذا الطلب');
    return sendTechMsg(chatId, `🚫 تم تسجيل اعتذارك عن الطلب <code>#${shortId}</code>.`);
  }

  if (String(order.technician_id) !== String(chatId)) {
    return answerCallback(TECH_BOT_TOKEN, cbq.id, '⚠️ هذا الطلب مسند لفني آخر', true);
  }

  if (action === 'tech_way') {
    try {
      await safeUpdateOrder(orderId, { status: 'ON_THE_WAY' });
      await answerCallback(TECH_BOT_TOKEN, cbq.id, '🚗 تم تحديث الحالة: في الطريق');
      return sendTechMsg(chatId, `🚗 تم تحديث حالة الطلب <code>#${shortId}</code> إلى: <b>في الطريق</b>`, buildTechActionKeyboard(orderId));
    } catch (err) {
      return answerCallback(TECH_BOT_TOKEN, cbq.id, 'خطأ في التحديث: ' + err.message, true);
    }
  }

  if (action === 'tech_arrived') {
    try {
      await safeUpdateOrder(orderId, { status: 'ARRIVED' });
      await answerCallback(TECH_BOT_TOKEN, cbq.id, '📍 تم تحديث الحالة: وصلت للعميل');
      return sendTechMsg(chatId, `📍 تم تحديث حالة الطلب <code>#${shortId}</code> إلى: <b>وصلت للعميل</b>`, buildTechActionKeyboard(orderId));
    } catch (err) {
      return answerCallback(TECH_BOT_TOKEN, cbq.id, 'خطأ في التحديث: ' + err.message, true);
    }
  }

  if (action === 'tech_finish') {
    techPendingInvoice.set(chatId, orderId);
    await answerCallback(TECH_BOT_TOKEN, cbq.id, '🧾 أدخل قيمة الخدمة بالجنيه');
    return sendTechMsg(
      chatId,
      `🧾 أدخل <b>قيمة الخدمة</b> المتفق عليها للطلب <code>#${shortId}</code> بالجنيه (سيُضاف تلقائياً 16% رسوم تشغيل للتطبيق):`
    );
  }
}

async function showAdminPanel(chatId) {
  const settings = await getAppSettings();
  return sendAdminMsg(
    `🎛️ <b>لوحة إدارة تطبيق صلّح — رشيد</b>\n` +
    `📱 رقم اتصالات كاش: <code>${settings.cashNumber}</code>\n` +
    `💳 حد المديونية: <b>${settings.debtLimit} ج.م</b>\n` +
    `📊 نسبة التشغيل: <b>16%</b>\n\n` +
    `👇 اختر إجراءً من الأزرار التالية:`,
    buildAdminPanelKeyboard(),
    chatId
  );
}

async function handleAdminMessage(msg) {
  const chatId = msg.chat.id;
  if (!isAdmin(chatId)) return sendAdminMsg('⛔ هذا البوت مخصص لإدارة تطبيق صلّح فقط.', null, chatId);

  const text = (msg.text || '').trim();
  if (!text) return;

  if (text === '/start' || text === '/menu' || text === '/admin' || text === '/cancel') {
    adminWizard.delete(String(chatId));
    return showAdminPanel(chatId);
  }

  const wiz = adminWizard.get(String(chatId));
  if (!wiz) return;

  // 1) خطوة بخطوة: إضافة فني جديد
  if (wiz.flow === 'add_tech') {
    if (wiz.step === 'name') {
      wiz.data.name = text;
      wiz.step = 'specialty';
      return sendAdminMsg('🔧 الخطوة 2/4: أرسل <b>تخصص الفني</b> (مثال: سباكة، كهرباء، تكييف، نجارة...):', null, chatId);
    }
    if (wiz.step === 'specialty') {
      wiz.data.specialty = text;
      wiz.step = 'chat_id';
      return sendAdminMsg('🆔 الخطوة 3/4: أرسل <b>Chat ID</b> الخاص بالفني على تليجرام:', null, chatId);
    }
    if (wiz.step === 'chat_id') {
      const parsedId = Number(text.replace(/[^\d-]/g, ''));
      if (!parsedId) {
        return sendAdminMsg('⚠️ Chat ID غير صحيح، أرسل رقماً صحيحاً:', null, chatId);
      }
      wiz.data.chat_id = parsedId;
      wiz.step = 'phone';
      return sendAdminMsg('📞 الخطوة 4/4: أرسل <b>رقم هاتف الفني</b> (أو اكتب <code>تخطي</code>):', null, chatId);
    }
    if (wiz.step === 'phone') {
      const phone = text === 'تخطي' ? '' : text;
      adminWizard.delete(String(chatId));
      const { error } = await sb.from('technicians').upsert({
        name: wiz.data.name,
        specialty: wiz.data.specialty,
        chat_id: wiz.data.chat_id,
        phone,
        active: true,
        suspended: false,
        debt: 0,
        fixed_rating: 4.8
      }, { onConflict: 'chat_id' });

      if (error) return sendAdminMsg('❌ خطأ في حفظ الفني: ' + error.message, buildAdminPanelKeyboard(), chatId);
      return sendAdminMsg(
        `✅ <b>تمت إضافة الفني بنجاح!</b>\n` +
        `👤 الاسم: <b>${wiz.data.name}</b>\n` +
        `🔧 التخصص: <b>${wiz.data.specialty}</b>\n` +
        `🆔 Chat ID: <code>${wiz.data.chat_id}</code>`,
        buildAdminPanelKeyboard(),
        chatId
      );
    }
  }

  // 2) خطوة بخطوة: تحديد تقييم فني بعد اختياره من القائمة
  if (wiz.flow === 'set_rating' && wiz.step === 'rate') {
    const rate = Number(text.replace(/[^\d.]/g, ''));
    if (Number.isNaN(rate) || rate < 1 || rate > 5) {
      return sendAdminMsg('⚠️ أرسل رقماً من <b>1</b> إلى <b>5</b> (مثال: <code>4.9</code>):', null, chatId);
    }
    const targetTech = wiz.data.tech;
    adminWizard.delete(String(chatId));
    await sb.from('technicians').update({ fixed_rating: rate }).eq('chat_id', targetTech.chat_id);
    return sendAdminMsg(
      `⭐ تم تحديث التقييم الثابت للفني <b>${targetTech.name}</b> إلى <b>${rate.toFixed(1)}</b>.`,
      buildAdminPanelKeyboard(),
      chatId
    );
  }

  // 3) خطوة بخطوة: إضافة منتج إعلاني
  if (wiz.flow === 'add_ad') {
    if (wiz.step === 'title') {
      wiz.data.title = text;
      wiz.step = 'price';
      return sendAdminMsg('💰 الخطوة 2/4: أرسل <b>سعر المنتج</b> بالجنيه (مثال: <code>450</code>):', null, chatId);
    }
    if (wiz.step === 'price') {
      const price = Number(text.replace(/[^\d.]/g, ''));
      if (!price || price <= 0) {
        return sendAdminMsg('⚠️ أرسل سعراً صحيحاً أكبر من صفر:', null, chatId);
      }
      wiz.data.price = price;
      wiz.step = 'details';
      return sendAdminMsg('📝 الخطوة 3/4: أرسل <b>تفاصيل المنتج</b> (أو اكتب <code>تخطي</code>):', null, chatId);
    }
    if (wiz.step === 'details') {
      wiz.data.details = text === 'تخطي' ? '' : text;
      wiz.step = 'image_url';
      return sendAdminMsg('🖼️ الخطوة 4/4: أرسل <b>رابط صورة المنتج</b> (أو اكتب <code>تخطي</code>):', null, chatId);
    }
    if (wiz.step === 'image_url') {
      const imageUrl = text === 'تخطي' ? '' : text;
      const item = { ...wiz.data, image_url: imageUrl, is_active: true };
      adminWizard.delete(String(chatId));

      const { error } = await sb.from('ad_products').insert(item);
      if (error) return sendAdminMsg('❌ خطأ في إضافة المنتج: ' + error.message, buildAdminPanelKeyboard(), chatId);

      return sendAdminMsg(
        `🛍️ <b>تمت إضافة المنتج الإعلاني بنجاح!</b>\n` +
        `📦 الاسم: <b>${item.title}</b>\n` +
        `💰 السعر: <b>${item.price} ج.م</b>\n` +
        `📝 التفاصيل: ${item.details || 'لا يوجد'}`,
        buildAdminPanelKeyboard(),
        chatId
      );
    }
  }

  // 4) خطوة بخطوة: تغيير رقم الكاش
  if (wiz.flow === 'change_cash' && wiz.step === 'cash') {
    const cashNumber = text.replace(/\s+/g, '');
    if (!cashNumber || cashNumber.length < 10) {
      return sendAdminMsg('⚠️ يرجى إدخال رقم اتصالات كاش صحيح (مثال: <code>01102222759</code>):', null, chatId);
    }
    adminWizard.delete(String(chatId));
    const updated = await updateAppSettings({ cashNumber });
    return sendAdminMsg(`📱 تم تحديث رقم اتصالات كاش إلى: <code>${updated.cashNumber}</code>`, buildAdminPanelKeyboard(), chatId);
  }

  // 5) خطوة بخطوة: تغيير حد الدين
  if (wiz.flow === 'change_debt_limit' && wiz.step === 'limit') {
    const debtLimit = Number(text.replace(/[^\d.]/g, ''));
    if (!debtLimit || debtLimit <= 0) {
      return sendAdminMsg('⚠️ يرجى إدخال رقم صحيح لحد المديونية (مثال: <code>500</code>):', null, chatId);
    }
    adminWizard.delete(String(chatId));
    const updated = await updateAppSettings({ debtLimit });
    return sendAdminMsg(`💳 تم تحديث حد المديونية إلى: <b>${updated.debtLimit} ج.م</b>`, buildAdminPanelKeyboard(), chatId);
  }
}

async function handleAdminCallback(cbq) {
  const chatId = cbq.from.id;
  if (!isAdmin(chatId)) return answerCallback(ADMIN_BOT_TOKEN, cbq.id, '⛔ غير مصرح لك بالوصول', true);

  const data = cbq.data || '';
  await answerCallback(ADMIN_BOT_TOKEN, cbq.id);

  if (data === 'adm_cancel_wizard') {
    adminWizard.delete(String(chatId));
    return showAdminPanel(chatId);
  }

  if (data === 'adm_list_techs') {
    const techs = await getAllTechnicians();
    if (!techs.length) return sendAdminMsg('👷 لا يوجد فنيون مسجلون حالياً.', buildAdminPanelKeyboard(), chatId);
    const lines = techs.map(
      (t) =>
        `• <b>${t.name}</b> (${t.specialty})\n` +
        `  💳 دين: <b>${Number(t.debt || 0).toFixed(2)} ج.م</b> | ⭐ تقييم: <b>${t.fixed_rating ?? 4.8}</b> | ${t.suspended ? '🔴 موقوف' : '🟢 نشط'} | <code>${t.chat_id}</code>`
    );
    return sendAdminMsg(`👷 <b>قائمة الفنيين والديون:</b>\n\n${lines.join('\n\n')}`, buildAdminPanelKeyboard(), chatId);
  }

  if (data === 'adm_recent_orders') {
    const { data: orders } = await sb.from('orders').select('*').order('created_at', { ascending: false }).limit(8);
    if (!orders || !orders.length) return sendAdminMsg('📋 لا توجد طلبات حديثة.', buildAdminPanelKeyboard(), chatId);
    const lines = orders.map(
      (o) => `• <code>#${String(o.id).slice(0, 6)}</code> | <b>${o.service_type}</b> | <b>${o.status}</b> | ${o.total_amount ? o.total_amount + ' ج.م' : '-'}`
    );
    return sendAdminMsg(`📋 <b>أحدث الطلبات:</b>\n\n${lines.join('\n')}`, buildAdminPanelKeyboard(), chatId);
  }

  if (data === 'adm_add_tech') {
    adminWizard.set(String(chatId), { flow: 'add_tech', step: 'name', data: {} });
    return sendAdminMsg('➕ <b>إضافة فني جديد (خطوة 1/4)</b>\nأرسل <b>اسم الفني الكامل</b>:', null, chatId);
  }

  if (data === 'adm_clear_debt') {
    const techs = await getAllTechnicians();
    if (!techs.length) return sendAdminMsg('👷 لا يوجد فنيون مسجلون.', buildAdminPanelKeyboard(), chatId);
    return sendAdminMsg(
      '💸 <b>تصفية دين فني</b>\nاختر الفني من القائمة التالية لتصفير مديونيته:',
      buildTechniciansPickerKeyboard(techs, 'adm_pick_clear_debt', (t) => `${Number(t.debt || 0).toFixed(0)} ج.م`),
      chatId
    );
  }

  if (data.startsWith('adm_pick_clear_debt:')) {
    const targetId = Number(data.split(':')[1]);
    const tech = await getTechnicianByChatId(targetId);
    await sb.from('technicians').update({ debt: 0, suspended: false, active: true }).eq('chat_id', targetId);
    await sendTechMsg(targetId, '✅ تم تأكيد السداد وتصفير مديونيتك وإعادة تفعيل حسابك في صلّح.').catch(() => {});
    return sendAdminMsg(
      `💸 تم تصفير مديونية الفني <b>${tech?.name || targetId}</b> وإعادة تفعيل حسابه.`,
      buildAdminPanelKeyboard(),
      chatId
    );
  }

  if (data === 'adm_toggle_tech') {
    const techs = await getAllTechnicians();
    if (!techs.length) return sendAdminMsg('👷 لا يوجد فنيون مسجلون.', buildAdminPanelKeyboard(), chatId);
    return sendAdminMsg(
      '⏯️ <b>إيقاف / تشغيل فني</b>\nاختر الفني من القائمة التالية لتبديل حالته:',
      buildTechniciansPickerKeyboard(techs, 'adm_pick_toggle_tech', (t) => (t.suspended ? 'موقوف' : 'نشط')),
      chatId
    );
  }

  if (data.startsWith('adm_pick_toggle_tech:')) {
    const targetId = Number(data.split(':')[1]);
    const tech = await getTechnicianByChatId(targetId);
    if (!tech) return sendAdminMsg('❌ الفني غير موجود.', buildAdminPanelKeyboard(), chatId);
    const nextSuspended = !tech.suspended;
    await sb.from('technicians').update({ suspended: nextSuspended, active: !nextSuspended }).eq('chat_id', targetId);
    return sendAdminMsg(
      `⏯️ تم تحديث حالة الفني <b>${tech.name}</b> إلى: <b>${nextSuspended ? '🔴 موقوف' : '🟢 نشط'}</b>.`,
      buildAdminPanelKeyboard(),
      chatId
    );
  }

  if (data === 'adm_set_rating') {
    const techs = await getAllTechnicians();
    if (!techs.length) return sendAdminMsg('👷 لا يوجد فنيون مسجلون.', buildAdminPanelKeyboard(), chatId);
    return sendAdminMsg(
      '⭐ <b>تحديد تقييم فني (خطوة 1/2)</b>\nاختر الفني من القائمة التالية:',
      buildTechniciansPickerKeyboard(techs, 'adm_pick_rating', (t) => `⭐ ${t.fixed_rating ?? 4.8}`),
      chatId
    );
  }

  if (data.startsWith('adm_pick_rating:')) {
    const targetId = Number(data.split(':')[1]);
    const tech = await getTechnicianByChatId(targetId);
    if (!tech) return sendAdminMsg('❌ الفني غير موجود.', buildAdminPanelKeyboard(), chatId);
    adminWizard.set(String(chatId), { flow: 'set_rating', step: 'rate', data: { tech } });
    return sendAdminMsg(
      `⭐ <b>تحديد تقييم فني (خطوة 2/2)</b>\nالفني المختار: <b>${tech.name}</b> (التقييم الحالي: <b>${tech.fixed_rating ?? 4.8}</b>)\n\nأرسل التقييم الجديد من <b>1</b> إلى <b>5</b>:`,
      null,
      chatId
    );
  }

  if (data === 'adm_add_ad') {
    adminWizard.set(String(chatId), { flow: 'add_ad', step: 'title', data: {} });
    return sendAdminMsg('🛍️ <b>إضافة منتج إعلاني (خطوة 1/4)</b>\nأرسل <b>اسم/عنوان المنتج</b>:', null, chatId);
  }

  if (data === 'adm_list_ads') {
    const { data: ads } = await sb.from('ad_products').select('*').order('created_at', { ascending: false }).limit(10);
    if (!ads || !ads.length) return sendAdminMsg('🛍️ لا توجد منتجات إعلانية حالياً.', buildAdminPanelKeyboard(), chatId);

    for (const p of ads) {
      const toggleLabel = p.is_active ? '⏸️ إيقاف المنتج' : '▶️ تفعيل المنتج';
      await sendAdminMsg(
        `📦 <b>${p.title}</b>\n💰 السعر: <b>${p.price} ج.م</b>\n📡 الحالة: ${p.is_active ? '🟢 مفعّل' : '🔴 متوقف'}`,
        {
          inline_keyboard: [[
            { text: toggleLabel, callback_data: `adm_ad_toggle:${p.id}` },
            { text: '🗑️ حذف المنتج', callback_data: `adm_ad_del:${p.id}` }
          ]]
        },
        chatId
      );
    }
    return showAdminPanel(chatId);
  }

  if (data.startsWith('adm_ad_toggle:')) {
    const adId = data.split(':')[1];
    const { data: ad } = await sb.from('ad_products').select('*').eq('id', adId).single();
    if (ad) {
      await sb.from('ad_products').update({ is_active: !ad.is_active }).eq('id', adId);
      return sendAdminMsg(`✅ تم ${!ad.is_active ? 'تفعيل' : 'إيقاف'} المنتج: <b>${ad.title}</b>`, buildAdminPanelKeyboard(), chatId);
    }
  }

  if (data.startsWith('adm_ad_del:')) {
    const adId = data.split(':')[1];
    await sb.from('ad_products').delete().eq('id', adId);
    return sendAdminMsg('🗑️ تم حذف المنتج الإعلاني بنجاح.', buildAdminPanelKeyboard(), chatId);
  }

  if (data === 'adm_change_cash') {
    adminWizard.set(String(chatId), { flow: 'change_cash', step: 'cash', data: {} });
    return sendAdminMsg('📱 <b>تغيير رقم اتصالات كاش</b>\nأرسل الرقم الجديد:', null, chatId);
  }

  if (data === 'adm_change_debt_limit') {
    adminWizard.set(String(chatId), { flow: 'change_debt_limit', step: 'limit', data: {} });
    return sendAdminMsg('💳 <b>تغيير حد المديونية</b>\nأرسل حد المديونية الجديد بالجنيه (مثال: <code>500</code>):', null, chatId);
  }

  const [payAction, techChatIdStr] = data.split(':');
  if (payAction === 'adm_pay_ok' && techChatIdStr) {
    const targetId = Number(techChatIdStr);
    await sb.from('technicians').update({ debt: 0, suspended: false, active: true }).eq('chat_id', targetId);
    await sendTechMsg(targetId, '✅ تم اعتماد إيصال التحويل وتصفير مديونيتك في صلّح.').catch(() => {});
    return sendAdminMsg(`✅ تم تأكيد الدفع وتصفير مديونية الفني <code>${targetId}</code>.`, buildAdminPanelKeyboard(), chatId);
  }

  if (payAction === 'adm_pay_no' && techChatIdStr) {
    const targetId = Number(techChatIdStr);
    await sendTechMsg(targetId, '❌ تم رفض إيصال التحويل من الإدارة؛ يرجى مراجعة الإدارة أو إرسال إيصال واضح.').catch(() => {});
    return sendAdminMsg(`❌ تم رفض إيصال الفني <code>${targetId}</code> وإبلاغه.`, buildAdminPanelKeyboard(), chatId);
  }
}

async function startBotPolling(token, onMessage, onCallback, label) {
  let offset = 0;
  while (true) {
    try {
      const updates = await tgCall(token, 'getUpdates', {
        offset,
        timeout: 25,
        allowed_updates: ['message', 'callback_query']
      });
      for (const upd of updates || []) {
        offset = upd.update_id + 1;
        if (upd.message) await onMessage(upd.message);
        else if (upd.callback_query) await onCallback(upd.callback_query);
      }
    } catch (err) {
      console.warn(`[${label} polling]`, err.message);
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
}

app.listen(PORT, () => {
  console.log(`Salh server running on port ${PORT}`);
  pollPendingOrders();
  setInterval(pollPendingOrders, 4000);
  startBotPolling(TECH_BOT_TOKEN, handleTechMessage, handleTechCallback, 'TechBot');
  startBotPolling(ADMIN_BOT_TOKEN, handleAdminMessage, handleAdminCallback, 'AdminBot');
});