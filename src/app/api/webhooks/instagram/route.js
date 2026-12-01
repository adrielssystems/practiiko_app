import { NextResponse } from "next/server";
export const dynamic = "force-dynamic";
import { processInstagramMessage } from "@/lib/ai/instagramAgent";
import { query } from "@/lib/db";
import { getInstagramGraphConfig } from "@/lib/instagramGraph";

const instagramDebounceMap = new Map();

// GET: Verificación de Webhook para Meta (Instagram)
export async function GET(req) {
  const { searchParams } = new URL(req.url);
  const mode = searchParams.get("hub.mode");
  const token = searchParams.get("hub.verify_token");
  const challenge = searchParams.get("hub.challenge");

  const VERIFY_TOKEN = process.env.INSTAGRAM_VERIFY_TOKEN;

  console.log(`[DEBUG] Validando Webhook. Recibido: ${token}, Esperado: ${VERIFY_TOKEN}`);

  if (mode === "subscribe" && token === VERIFY_TOKEN) {
    return new Response(challenge, { status: 200 });
  }

  return new Response("Forbidden", { status: 403 });
}

async function getInstagramMediaCaption(mediaId) {
  const PAGE_ACCESS_TOKEN = process.env.INSTAGRAM_PAGE_ACCESS_TOKEN?.trim();
  if (!PAGE_ACCESS_TOKEN || !mediaId) return null;

  try {
    const { baseUrl } = getInstagramGraphConfig(PAGE_ACCESS_TOKEN);
    const url = `${baseUrl}/${mediaId}?fields=caption,media_type,permalink&access_token=${PAGE_ACCESS_TOKEN}`;
    const res = await fetch(url);
    const data = await res.json();
    if (data.error) {
      console.warn("[FETCH MEDIA NOTICE]:", data.error.message);
      return null;
    }
    return data.caption || null;
  } catch (e) {
    console.error("[FETCH MEDIA EXCEPTION]:", e);
    return null;
  }
}

// POST: Recepción de mensajes y comentarios de Instagram
export async function POST(req) {
  try {
    const protocol = req.headers.get("x-forwarded-proto") || "https";
    const host = req.headers.get("x-forwarded-host") || req.headers.get("host") || "auto.practiiko.com";
    let baseUrl = `${protocol}://${host}`;
    // Evitar que URLs locales o de red interna docker se usen para las fotos de Meta Graph API
    if (baseUrl.includes("localhost") || baseUrl.includes("practiiko_app") || baseUrl.includes("127.0.0.1") || baseUrl.includes("::1")) {
      baseUrl = "https://auto.practiiko.com";
    }

    const body = await req.json();

    // Loguear el evento completo para depuración en el panel
    await query(
      "INSERT INTO webhook_logs (event_type, payload) VALUES ($1, $2)",
      [body.object || 'unknown', JSON.stringify(body)]
    );

    if (body.object === "instagram") {
      for (const entry of body.entry) {
        // --- 1. PROCESAR MENSAJES (DMs) ---
        if (entry.messaging) {
          const pageId = entry.id; // El ID de la página de Practiiko

          for (const messaging of entry.messaging) {
            const senderId = messaging.sender?.id;

            // IGNORAR REACCIONES A MENSAJES (DMs)
            if (messaging.reaction) {
              console.log("[WEBHOOK] Reacción a mensaje detectada. Ignorando.");
              continue;
            }

            // --- AUTO-TAKEOVER & GUARDADO DE MENSAJES DE ASESORES ---
            // Si el remitente es la misma página (eco) o is_echo es true
            if (senderId === pageId || messaging.message?.is_echo === true) {
              const recipientId = messaging.recipient?.id;
              let outMessage = messaging.message?.text || "";
              const isOutImage = messaging.message?.attachments?.some(att => att.type === 'image');
              
              if (isOutImage && !outMessage) outMessage = "[Imagen/Media enviada por asesor]";

              if (outMessage && recipientId) {
                 // Verificar si la IA envió exactamente este mensaje en el último minuto (es un eco de la API)
                 const recentMsg = await query(
                   `SELECT id FROM instagram_messages 
                    WHERE session_id = $1 
                    AND message->>'role' = 'assistant' 
                    AND message->>'content' = $2 
                    AND created_at >= NOW() - INTERVAL '1 minute'`,
                   [recipientId, outMessage]
                 );

                 if (recentMsg.rowCount === 0) {
                    // Es un mensaje nuevo de un humano enviado directamente desde la app
                    await query(
                      `INSERT INTO instagram_messages (session_id, message, source) VALUES ($1, $2, 'dm')`,
                      [recipientId, JSON.stringify({ role: 'assistant', content: outMessage })]
                    );
                    // Auto-pausar el bot para ceder el control al asesor
                    await query(
                      `UPDATE instagram_customers SET ai_enabled = false WHERE id = $1`,
                      [recipientId]
                    );
                    console.log(`[INSTAGRAM DM] Intervención humana detectada hacia ${recipientId}. Bot pausado y mensaje saliente guardado en dashboard.`);
                 }
              }
              continue;
            }

            const isImageAttachment = messaging.message?.attachments?.some(att => att.type === 'image');

            if (messaging.message?.text || isImageAttachment || messaging.referral) {
              let userMessage = messaging.message?.text || "";

              // Detectar si el DM proviene de un post, reel, anuncio o historia
              let postContext = null;
              const referralMediaId = messaging.referral?.target_id || messaging.referral?.post_id || messaging.message?.reply_to?.story?.id;
              if (referralMediaId) {
                const caption = await getInstagramMediaCaption(referralMediaId);
                if (caption) {
                  postContext = caption;
                  console.log(`[INSTAGRAM DM REFERRAL] Contexto de publicación detectado (${referralMediaId}): "${caption.slice(0, 80)}..."`);
                }
              }

              if (isImageAttachment) {
                const mNorm = userMessage.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
                const triggersHumanOrBuy = 
                  mNorm.includes("asesor") || mNorm.includes("humano") || mNorm.includes("persona") || mNorm.includes("atenderme") || mNorm.includes("hablar con alguien") ||
                  mNorm.includes("comprar") || mNorm.includes("pagar") || mNorm.includes("transferencia") || mNorm.includes("pago") || mNorm.includes("deposito") || mNorm.includes("cuenta") || mNorm.includes("quiero") || mNorm.includes("llevar") || mNorm.includes("zelle");

                if (!triggersHumanOrBuy) {
                  userMessage = "[Imagen]";
                }
              }
              console.log(`[INSTAGRAM DM] Nuevo mensaje de ${senderId}: ${userMessage}`);

              // Obtener info del usuario y guardar en DB
              const userInfo = await getInstagramUserInfo(senderId);
              if (userInfo) {
                await query(
                  `INSERT INTO instagram_customers (id, username, full_name, last_seen) 
                   VALUES ($1, $2, $3, NOW()) 
                   ON CONFLICT (id) DO UPDATE SET username = $2, full_name = $3, last_seen = NOW()`,
                  [senderId, userInfo.username, userInfo.name || userInfo.username]
                );
              }

              // 0. GUARDAR MENSAJE DEL USUARIO INMEDIATAMENTE
              await query(
                `INSERT INTO instagram_messages (session_id, message, source) VALUES ($1, $2, $3)`,
                [senderId, JSON.stringify({ role: 'user', content: userMessage }), 'dm']
              );

              // 1. Verificar Breaker Global
              const globalRes = await query("SELECT value FROM app_settings WHERE key = 'global_bot_enabled'");
              const isGlobalEnabled = globalRes.rows.length > 0 ? globalRes.rows[0].value === 'true' : true;

              // 🌟 WHITELIST DE PRUEBAS IG
              const TEST_ACCOUNTS = ['practiiko']; // Puedes añadir tu @username personal aquí
              const isTester = TEST_ACCOUNTS.includes(userInfo?.username) || TEST_ACCOUNTS.includes(senderId);

              if (!isGlobalEnabled && !isTester) {
                console.log(`[INSTAGRAM DM] BREAKER GLOBAL ACTIVADO. IA pausada mundialmente. Ignorando a ${senderId}.`);
                return NextResponse.json({ status: "global_paused" });
              }

              // 2. Verificar si el bot está pausado para este cliente
              const customerRes = await query("SELECT ai_enabled, followup_status FROM instagram_customers WHERE id = $1", [senderId]);
              const isAiEnabled = customerRes.rows[0]?.ai_enabled ?? true;
              const followupStatus = customerRes.rows[0]?.followup_status ?? 'none';

              if (!isAiEnabled) {
                console.log(`[INSTAGRAM DM] Bot pausado para ${senderId}. No se generará respuesta automática.`);
                return NextResponse.json({ status: "bot_paused" });
              }

              const customerName = userInfo?.name || userInfo?.username || 'Cliente';

              // --- INTERCEPCIÓN DE RESPUESTA A SEGUIMIENTO ---
              if (followupStatus === 'sent') {
                console.log(`[INSTAGRAM DM] Cliente ${senderId} respondió al seguimiento. Pausando bot y alertando.`);
                
                try {
                  await query(
                    "UPDATE instagram_customers SET followup_status = 'replied', ai_enabled = false, requires_human = true WHERE id = $1",
                    [senderId]
                  );
                } catch (e) {
                  await query(
                    "UPDATE instagram_customers SET followup_status = 'replied', ai_enabled = false WHERE id = $1",
                    [senderId]
                  );
                }

                const usernameInfo = userInfo?.username ? `@${userInfo.username}` : senderId;
                const notifyText = `🚨 RESPUESTA A SEGUIMIENTO\n\n*Canal:* INSTAGRAM\n*Cliente:* ${customerName} (${usernameInfo})\n*Mensaje:* "${userMessage}"\n\n👇 Panel:\nhttps://auto.practiiko.com/instagram/${senderId}`;
                const adminPhone = "584248068515";
                const groupId = process.env.NOTIFICATIONS_GROUP_ID;

                try {
                  const EVO_URL = process.env.EVOLUTION_API_URL;
                  const EVO_KEY = process.env.EVOLUTION_API_KEY;
                  const EVO_INSTANCE = process.env.EVOLUTION_INSTANCE || "Practiiko";

                  if (EVO_URL) {
                    await fetch(`${EVO_URL}/message/sendText/${EVO_INSTANCE}`, {
                      method: 'POST',
                      headers: { 'Content-Type': 'application/json', 'apikey': EVO_KEY },
                      body: JSON.stringify({ number: adminPhone, text: notifyText })
                    });
                    if (groupId) {
                      await fetch(`${EVO_URL}/message/sendText/${EVO_INSTANCE}`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json', 'apikey': EVO_KEY },
                        body: JSON.stringify({ number: groupId, text: notifyText })
                      });
                    }
                  }
                } catch (e) {
                  console.error("Error notificando respuesta a seguimiento IG:", e);
                }

                return NextResponse.json({ status: "followup_replied_takeover" });
              }

              // 2. Procesar con IA si está habilitado (con debounce de 5 segundos)
              let debounceState = instagramDebounceMap.get(senderId);
              if (debounceState) {
                clearTimeout(debounceState.timer);
                debounceState.messages.push(userMessage);
                debounceState.customerName = customerName;
                debounceState.baseUrl = baseUrl;
                if (postContext && !debounceState.postContext) {
                  debounceState.postContext = postContext;
                }
              } else {
                debounceState = {
                  messages: [userMessage],
                  customerName,
                  baseUrl,
                  postContext,
                  timer: null
                };
                instagramDebounceMap.set(senderId, debounceState);
              }

              debounceState.timer = setTimeout(async () => {
                instagramDebounceMap.delete(senderId);

                const combinedMessage = debounceState.messages.join(" ").trim();
                console.log(`[INSTAGRAM DM DEBOUNCE] Procesando mensajes combinados para ${senderId} ("${debounceState.customerName}"): "${combinedMessage}"`);

                try {
                  // Activar indicador de "Escribiendo..." (puntos suspensivos) en el chat de Instagram
                  await sendInstagramSenderAction(senderId, "typing_on");

                  const aiResponse = await processInstagramMessage(combinedMessage, senderId, debounceState.customerName, debounceState.baseUrl, 'dm', null, debounceState.postContext);
                  
                  if (aiResponse.ignored) {
                    console.log(`[INSTAGRAM DM DEBOUNCE] Respuesta de IA ignorada (bot pausado) para ${senderId}.`);
                    return;
                  }

                  // Pequeña pausa natural para que el usuario aprecie los puntos de "escribiendo..."
                  await new Promise(r => setTimeout(r, 1200));

                  if (aiResponse.isWelcomeTemplate) {
                    // Enviar primero el audio de beneficios genéricos (.m4a para compatibilidad nativa con Instagram)
                    const audioUrl = `https://auto.practiiko.com/api/media/voice_beneficios.m4a?v=2`;
                    console.log(`[INSTAGRAM DM] Despachando audio nativo de beneficios a ${senderId}: ${audioUrl}`);
                    await sendInstagramAudio(senderId, audioUrl);
                    await new Promise(r => setTimeout(r, 2000));
                    
                    await sendInstagramWelcomeTemplate(senderId, aiResponse.text);
                  } else {
                    await sendInstagramMessage(senderId, aiResponse.text);
                    if (aiResponse.imageUrls && aiResponse.imageUrls.length > 0) {
                      for (const imgUrl of aiResponse.imageUrls) {
                        await sendInstagramImage(senderId, imgUrl);
                      }
                    }
                  }
                  console.log(`[INSTAGRAM DM] Respuesta enviada a ${senderId}`);
                } catch (e) {
                  console.error("[ERROR ASYNC DM]:", e);
                }
              }, 4000);
            }
          }
        }

        // --- 2. PROCESAR COMENTARIOS ---
        if (entry.changes) {
          const pageId = entry.id;

          for (const change of entry.changes) {
            if (change.field === "comments") {
              const commentId = change.value.id;
              const senderId = change.value.from?.id;
              const mediaId = change.value.media?.id;

              // FILTRO CRÍTICO: Solo procesar cuando se AGREGAN nuevos comentarios (evita responder a likes, reacciones, ediciones o eliminaciones)
              if (change.value.verb && change.value.verb !== "add") {
                console.log(`[WEBHOOK] Cambio en comentarios con verbo '${change.value.verb}'. Ignorando.`);
                continue;
              }

              // FILTRO CRÍTICO: No responder a comentarios hechos por la propia página
              if (senderId === pageId) {
                console.log("[WEBHOOK] Comentario propio detectado. Ignorando.");
                continue;
              }

              const userMessage = change.value.text;
              const username = change.value.from?.username;

              console.log(`[INSTAGRAM COMMENT] Nuevo de @${username} en ${commentId} (Media: ${mediaId || 'N/A'}): ${userMessage}`);

              // Obtener el caption de la publicación comentada para darle contexto al bot
              let postContext = null;
              if (mediaId) {
                postContext = await getInstagramMediaCaption(mediaId);
                if (postContext) {
                  console.log(`[INSTAGRAM COMMENT MEDIA] Contexto del post detectado: "${postContext.slice(0, 80)}..."`);
                }
              }

              // Guardar cliente
              await query(
                `INSERT INTO instagram_customers (id, username, full_name, last_seen) 
                 VALUES ($1, $2, $3, NOW()) 
                 ON CONFLICT (id) DO UPDATE SET username = $2, full_name = $3, last_seen = NOW()`,
                [senderId, username, username]
              );

              // 0. GUARDAR MENSAJE DEL USUARIO INMEDIATAMENTE
              await query(
                `INSERT INTO instagram_messages (session_id, message, source, comment_id) VALUES ($1, $2, $3, $4)`,
                [senderId, JSON.stringify({ role: 'user', content: userMessage }), 'comment', commentId]
              );

              // Verificar Breaker Global
              const globalRes = await query("SELECT value FROM app_settings WHERE key = 'global_bot_enabled'");
              const isGlobalEnabled = globalRes.rows.length > 0 ? globalRes.rows[0].value === 'true' : true;

              // 🌟 WHITELIST DE PRUEBAS IG
              const TEST_ACCOUNTS = ['practiiko']; // Puedes añadir tu @username personal aquí
              const isTester = TEST_ACCOUNTS.includes(username) || TEST_ACCOUNTS.includes(senderId);

              if (!isGlobalEnabled && !isTester) {
                console.log(`[INSTAGRAM COMMENT] BREAKER GLOBAL ACTIVADO. IA pausada mundialmente.`);
                return NextResponse.json({ status: "global_paused" });
              }

              // Verificar pausa del bot individual
              const customerRes = await query("SELECT ai_enabled FROM instagram_customers WHERE id = $1", [senderId]);
              const isAiEnabled = customerRes.rows[0]?.ai_enabled ?? true;

              if (!isAiEnabled) {
                console.log(`[INSTAGRAM COMMENT] Bot pausado para ${senderId}. No se generará respuesta automática.`);
                return NextResponse.json({ status: "bot_paused" });
              }

              processInstagramMessage(userMessage, senderId, username || 'Cliente', baseUrl, 'comment', commentId, postContext).then(async (aiResponse) => {
                if (aiResponse.text) {
                  // 1. Responder públicamente al comentario con la frase aleatoria elegida
                  await replyToInstagramComment(commentId, aiResponse.text);

                  // 2. Enviar por DM el audio de beneficios y la plantilla con el botón
                  const dmText = aiResponse.dmText || `Estás solo a un CLIC de distancia para transformar tu hogar.\nDescubre nuestros productos modernos, funcionales, innovadores y de tendencia; creados para darle a su hogar el estilo y confort que se merece.`;
                  try {
                    await sendInstagramPrivateReply(commentId, dmText, pageId, senderId);
                    if (aiResponse.imageUrls && aiResponse.imageUrls.length > 0) {
                      for (const imgUrl of aiResponse.imageUrls) {
                        await sendInstagramImage(senderId, imgUrl);
                      }
                    }
                  } catch (dmErr) {
                    console.warn("[INSTAGRAM DM NOTICE] El mensaje privado (DM) no pudo enviarse por política de ventana de Meta:", dmErr.message);
                  }
                }
              }).catch(e => console.error("[ERROR ASYNC COMMENT]:", e));
            }
          }
        }
      }
    }

    return NextResponse.json({ status: "success" });
  } catch (error) {
    console.error("[ERROR WEBHOOK]:", error);
    return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
  }
}

// Función para responder a un comentario de Instagram
async function replyToInstagramComment(commentId, text) {
  const PAGE_ACCESS_TOKEN = process.env.INSTAGRAM_PAGE_ACCESS_TOKEN?.trim();
  if (!PAGE_ACCESS_TOKEN) return;

  const { baseUrl } = getInstagramGraphConfig(PAGE_ACCESS_TOKEN);
  const url = `${baseUrl}/${commentId}/replies`;

  try {
    const response = await fetch(url, { 
      method: "POST",
      headers: { 
        "Content-Type": "application/json",
        "Authorization": `Bearer ${PAGE_ACCESS_TOKEN}`
      },
      body: JSON.stringify({ message: text })
    });
    const data = await response.json();
    if (data.error) {
      console.error("[ERROR REPLY COMMENT]:", data.error);
    }
  } catch (e) {
    console.error("[EXCEPTION REPLY COMMENT]:", e);
  }
}

async function getInstagramUserInfo(userId) {
  const PAGE_ACCESS_TOKEN = process.env.INSTAGRAM_PAGE_ACCESS_TOKEN?.trim();
  if (!PAGE_ACCESS_TOKEN) return null;

  try {
    const { baseUrl } = getInstagramGraphConfig(PAGE_ACCESS_TOKEN);
    const url = `${baseUrl}/${userId}?fields=username,name&access_token=${PAGE_ACCESS_TOKEN}`;
    const res = await fetch(url);
    const data = await res.json();
    if (data.error) {
      console.error("[ERROR FETCH USER]:", data.error);
      return null;
    }
    return data;
  } catch (e) {
    console.error("[FETCH USER EXCEPTION]:", e);
    return null;
  }
}

// Función para enviar acciones de remitente (animación de "Escribiendo..." y "Visto")
async function sendInstagramSenderAction(recipientId, action = "typing_on") {
  const PAGE_ACCESS_TOKEN = process.env.INSTAGRAM_PAGE_ACCESS_TOKEN?.trim();
  if (!PAGE_ACCESS_TOKEN || !recipientId) return;

  const { baseUrl, accountId } = getInstagramGraphConfig(PAGE_ACCESS_TOKEN);
  const url = `${baseUrl}/${accountId}/messages`;

  try {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${PAGE_ACCESS_TOKEN}`
      },
      body: JSON.stringify({
        recipient: { id: recipientId },
        sender_action: action
      })
    });
    const data = await response.json();
    if (data.error) {
      console.warn(`[INSTAGRAM SENDER ACTION WARN]:`, data.error.message);
    } else {
      console.log(`[INSTAGRAM SENDER ACTION] Acción '${action}' enviada a ${recipientId}`);
    }
  } catch (e) {
    console.error(`[EXCEPTION SENDER ACTION]:`, e);
  }
}

// Función para enviar mensajes vía API de Instagram (Graph API)
async function sendInstagramMessage(recipientId, text) {
  const PAGE_ACCESS_TOKEN = process.env.INSTAGRAM_PAGE_ACCESS_TOKEN?.trim();

  if (!PAGE_ACCESS_TOKEN) {
    console.error("Falta INSTAGRAM_PAGE_ACCESS_TOKEN en las variables de entorno.");
    return;
  }

  const { baseUrl, accountId } = getInstagramGraphConfig(PAGE_ACCESS_TOKEN);
  const url = `${baseUrl}/${accountId}/messages`;

  // 1. Si el mensaje contiene enlaces al catálogo o WhatsApp, enviar tarjeta con botones clickeables
  const hasCatalogOrWa = text.includes("practiiko.com") || text.includes("wa.me");

  if (hasCatalogOrWa) {
    const templatePayload = {
      recipient: { id: recipientId },
      message: {
        attachment: {
          type: "template",
          payload: {
            template_type: "generic",
            elements: [
              {
                title: "Practiiko 💎",
                subtitle: "¡Hola! Gracias por comunicarte. Elige una opción:",
                buttons: [
                  {
                    type: "web_url",
                    url: "https://practiiko.com/catalogo",
                    title: "📖 Ver Catálogo Web"
                  },
                  {
                    type: "web_url",
                    url: "https://wa.me/584248948664",
                    title: "💬 Chat de WhatsApp"
                  }
                ]
              }
            ]
          }
        }
      }
    };

    try {
      const response = await fetch(url, {
        method: "POST",
        headers: { 
          "Content-Type": "application/json",
          "Authorization": `Bearer ${PAGE_ACCESS_TOKEN}`
        },
        body: JSON.stringify(templatePayload),
      });

      const data = await response.json();
      if (!data.error) {
        console.log(`[INSTAGRAM DM TEMPLATE] Tarjeta con botones clickeables enviada a ${recipientId}`);
      } else {
        console.warn("[INSTAGRAM DM TEMPLATE WARN]:", data.error);
      }
    } catch (e) {
      console.error("[ERROR SENDING INSTAGRAM TEMPLATE]:", e);
    }
  }

  // 2. Enviar el mensaje de texto principal
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { 
        "Content-Type": "application/json",
        "Authorization": `Bearer ${PAGE_ACCESS_TOKEN}`
      },
      body: JSON.stringify({
        recipient: { id: recipientId },
        message: { text: text },
      }),
    });

    const data = await response.json();
    if (data.error) {
      console.error("[ERROR INSTAGRAM API]:", data.error);
    }
  } catch (e) {
    console.error("[ERROR SENDING MESSAGE]:", e);
  }
}

// Función para enviar respuesta privada a un comentario (DM automático con audio nativo y botón PULSA ACÁ)
async function sendInstagramPrivateReply(commentId, text, igId = "me", senderId = null) {
  const PAGE_ACCESS_TOKEN = process.env.INSTAGRAM_PAGE_ACCESS_TOKEN?.trim();
  if (!PAGE_ACCESS_TOKEN) return;

  const audioUrl = "https://auto.practiiko.com/api/media/voice_beneficios.m4a?v=2";
  const whatsappUrl = "https://wa.me/584248948664?text=Quiero%20transformar%20mi%20hogar";
  const catalogUrl = "https://practiiko.com/catalogo";

  // 1. Enviar el audio nativo de beneficios genéricos (voice de beneficios)
  if (senderId) {
    try {
      console.log(`[INSTAGRAM COMMENT PRIVATE] Despachando audio nativo de beneficios a ${senderId}: ${audioUrl}`);
      await sendInstagramAudio(senderId, audioUrl);
      await new Promise(r => setTimeout(r, 1500));
    } catch (audioErr) {
      console.warn("[INSTAGRAM COMMENT PRIVATE AUDIO WARN]:", audioErr.message);
    }
  }

  // 2. Intentar primero enviar la plantilla oficial con botón PULSA ACÁ hacia el senderId directamente (como un DM nativo)
  let directTemplateSent = false;
  if (senderId) {
    try {
      const templateDirectPayload = {
        recipient: { id: senderId },
        message: {
          attachment: {
            type: "template",
            payload: {
              template_type: "generic",
              elements: [
                {
                  title: "Practiiko 💎",
                  subtitle: text || "Estás solo a un CLIC de distancia para transformar tu hogar.",
                  buttons: [
                    {
                      type: "web_url",
                      url: whatsappUrl,
                      title: "📲 PULSA ACÁ"
                    }
                  ]
                }
              ]
            }
          }
        }
      };

      const { baseUrl, accountId } = getInstagramGraphConfig(PAGE_ACCESS_TOKEN, igId);
      const directRes = await fetch(`${baseUrl}/${accountId}/messages`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${PAGE_ACCESS_TOKEN}`
        },
        body: JSON.stringify(templateDirectPayload)
      });
      const directData = await directRes.json();
      if (!directData.error) {
        directTemplateSent = true;
        console.log(`[INSTAGRAM] Plantilla con botón enviada exitosamente por DM directo a ${senderId}`);
        // Guardar mensaje en base de datos
        await query(
          `INSERT INTO instagram_messages (session_id, message, source, comment_id) VALUES ($1, $2, 'dm', $3)`,
          [senderId, JSON.stringify({ role: 'assistant', content: text, template: true }), commentId]
        );
      } else {
        console.log(`[INSTAGRAM] Envío directo a senderId ${senderId} indicó:`, directData.error.message);
      }
    } catch (directErr) {
      console.warn("[INSTAGRAM DIRECT DM ERR]:", directErr.message);
    }
  }

  // 3. Si no se pudo enviar directamente por DM (ej. ventana de 24h cerrada para senderId), usar Private Reply por comment_id
  if (!directTemplateSent && commentId) {
    const { baseUrl, accountId } = getInstagramGraphConfig(PAGE_ACCESS_TOKEN, igId);
    const url = `${baseUrl}/${accountId}/messages`;

    // Intentar plantilla genérica con comment_id
    const templatePayload = {
      recipient: { comment_id: commentId },
      message: {
        attachment: {
          type: "template",
          payload: {
            template_type: "generic",
            elements: [
              {
                title: "Practiiko 💎",
                subtitle: text || "Estás solo a un CLIC de distancia para transformar tu hogar.",
                buttons: [
                  {
                    type: "web_url",
                    url: whatsappUrl,
                    title: "📲 PULSA ACÁ"
                  }
                ]
              }
            ]
          }
        }
      }
    };

    try {
      const response = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${PAGE_ACCESS_TOKEN}`
        },
        body: JSON.stringify(templatePayload)
      });
      const data = await response.json();

      if (data.error) {
        console.warn("[PRIVATE REPLY TEMPLATE WARN]:", data.error.message, "-> Usando fallback de texto formateado con botón/enlace...");
        const fallbackText = `${text}\n\n📲 *PULSA ACÁ PARA ATENCIÓN INMEDIATA:*\n👉 ${whatsappUrl}\n\n📖 *Catálogo:* ${catalogUrl}`;
        await sendInstagramPrivateReplyText(commentId, fallbackText, igId, senderId);
      } else {
        console.log(`[INSTAGRAM] Respuesta privada estandarizada enviada al comentario ${commentId}`);
        if (senderId) {
          await query(
            `INSERT INTO instagram_messages (session_id, message, source, comment_id) VALUES ($1, $2, 'dm', $3)`,
            [senderId, JSON.stringify({ role: 'assistant', content: text, template: true }), commentId]
          );
        }
      }
    } catch (e) {
      console.error("[EXCEPTION PRIVATE REPLY TEMPLATE]:", e);
      const fallbackText = `${text}\n\n📲 *PULSA ACÁ PARA ATENCIÓN INMEDIATA:*\n👉 ${whatsappUrl}\n\n📖 *Catálogo:* ${catalogUrl}`;
      await sendInstagramPrivateReplyText(commentId, fallbackText, igId, senderId);
    }
  }
}

async function sendInstagramPrivateReplyText(commentId, text, igId = "me", senderId = null) {
  const PAGE_ACCESS_TOKEN = process.env.INSTAGRAM_PAGE_ACCESS_TOKEN?.trim();
  if (!PAGE_ACCESS_TOKEN) return;

  const { baseUrl, accountId } = getInstagramGraphConfig(PAGE_ACCESS_TOKEN, igId);
  const url = `${baseUrl}/${accountId}/messages`;

  try {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${PAGE_ACCESS_TOKEN}`
      },
      body: JSON.stringify({
        recipient: { comment_id: commentId },
        message: { text: text }
      })
    });
    const data = await response.json();
    if (data.error) {
      console.error("[ERROR PRIVATE REPLY TEXT]:", data.error);
    } else {
      console.log(`[INSTAGRAM] Respuesta privada de texto enviada al comentario ${commentId}`);
      if (senderId) {
        await query(
          `INSERT INTO instagram_messages (session_id, message, source, comment_id) VALUES ($1, $2, 'dm', $3)`,
          [senderId, JSON.stringify({ role: 'assistant', content: text }), commentId]
        );
      }
    }
  } catch (e) {
    console.error("[EXCEPTION PRIVATE REPLY TEXT]:", e);
  }
}

async function sendInstagramImage(recipientId, imageUrl) {
  const PAGE_ACCESS_TOKEN = process.env.INSTAGRAM_PAGE_ACCESS_TOKEN?.trim();
  if (!PAGE_ACCESS_TOKEN) {
    console.error("Falta INSTAGRAM_PAGE_ACCESS_TOKEN en las variables de entorno.");
    return;
  }

  // Meta/Instagram DM no soporta formato .webp (Error 100 / Subcode 2534080).
  // La API de medios de Practiiko (/api/media/*) convierte dinámicamente WebP a JPEG al vuelo
  // si se solicita la extensión .jpeg de una imagen que físicamente es .webp en el servidor.
  let formattedUrl = imageUrl;
  if (formattedUrl && formattedUrl.endsWith(".webp")) {
    formattedUrl = formattedUrl.replace(/\.webp$/i, ".jpeg");
  }

  const { baseUrl, accountId } = getInstagramGraphConfig(PAGE_ACCESS_TOKEN);
  const url = `${baseUrl}/${accountId}/messages`;
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { 
        "Content-Type": "application/json",
        "Authorization": `Bearer ${PAGE_ACCESS_TOKEN}`
      },
      body: JSON.stringify({
        recipient: { id: recipientId },
        message: {
          attachment: {
            type: "image",
            payload: {
              url: formattedUrl,
              is_reusable: true
            }
          }
        },
      }),
    });
    const data = await response.json();
    if (data.error) {
      console.error("[ERROR INSTAGRAM IMAGE API]:", data.error);
    }
  } catch (e) {
    console.error("[ERROR SENDING INSTAGRAM IMAGE]:", e);
  }
}

async function sendInstagramAudio(recipientId, audioUrl) {
  const PAGE_ACCESS_TOKEN = process.env.INSTAGRAM_PAGE_ACCESS_TOKEN?.trim();
  if (!PAGE_ACCESS_TOKEN) return;

  const { baseUrl, accountId } = getInstagramGraphConfig(PAGE_ACCESS_TOKEN);
  const url = `${baseUrl}/${accountId}/messages`;
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { 
        "Content-Type": "application/json",
        "Authorization": `Bearer ${PAGE_ACCESS_TOKEN}`
      },
      body: JSON.stringify({
        recipient: { id: recipientId },
        message: {
          attachment: {
            type: "audio",
            payload: {
              url: audioUrl
            }
          }
        },
      }),
    });
    const data = await response.json();
    if (data.error) console.error("[ERROR INSTAGRAM AUDIO]:", data.error);
    else console.log(`[INSTAGRAM] Audio enviado a ${recipientId}`);
  } catch (e) {
    console.error("[ERROR SENDING INSTAGRAM AUDIO]:", e);
  }
}

async function sendInstagramWelcomeTemplate(recipientId, text) {
  const PAGE_ACCESS_TOKEN = process.env.INSTAGRAM_PAGE_ACCESS_TOKEN?.trim();
  if (!PAGE_ACCESS_TOKEN) return;

  const { baseUrl, accountId } = getInstagramGraphConfig(PAGE_ACCESS_TOKEN);
  const url = `${baseUrl}/${accountId}/messages`;
  
  const templatePayload = {
    recipient: { id: recipientId },
    message: {
      attachment: {
        type: "template",
        payload: {
          template_type: "generic",
          elements: [
            {
              title: "Practiiko 💎",
              subtitle: text || "¡Hola! Gracias por comunicarte.",
              buttons: [
                {
                  type: "web_url",
                  url: "https://wa.me/584248948664?text=Quiero%20transformar%20mi%20hogar",
                  title: "📲 PULSA ACÁ"
                }
              ]
            }
          ]
        }
      }
    }
  };

  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { 
        "Content-Type": "application/json",
        "Authorization": `Bearer ${PAGE_ACCESS_TOKEN}`
      },
      body: JSON.stringify(templatePayload),
    });
    const data = await response.json();
    if (data.error) {
      console.warn("[WELCOME TEMPLATE WARN]:", data.error);
      // Fallback
      await sendInstagramMessage(recipientId, text + "\n\n👉 https://wa.me/584248948664?text=Quiero%20transformar%20mi%20hogar");
    } else {
      console.log(`[INSTAGRAM] Welcome Template enviado a ${recipientId}`);
    }
  } catch (e) {
    console.error("[ERROR SENDING WELCOME TEMPLATE]:", e);
  }
}
