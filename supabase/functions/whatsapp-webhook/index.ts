import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const VERIFY_TOKEN = Deno.env.get("WHATSAPP_VERIFY_TOKEN") ?? "";
const APP_SECRET = Deno.env.get("WHATSAPP_APP_SECRET") ?? "";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SUPABASE_SERVICE_ROLE_KEY =
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const AI_AGENT_INTERNAL_SECRET =
  Deno.env.get("AI_AGENT_INTERNAL_SECRET") ?? "";
const OPENAI_API_KEY =
  Deno.env.get("OPENAI_API_KEY") ?? "";

const supabase = createClient(
  SUPABASE_URL,
  SUPABASE_SERVICE_ROLE_KEY,
);

const jsonHeaders = {
  "Content-Type": "application/json",
};

type Connection = {
  id: string;
  organization_id: string;
  phone_number_id: string;
};

type Conversation = {
  id: string;
  contact_name?: string | null;
};

type MetaChange = {
  field?: string;
  value?: Record<string, any>;
};

type AiAgentResponse = {
  ok?: boolean;
  messages?: string[];
  reply?: string;
  handoff?: boolean;
  handoff_reason?: string | null;
  conversation_id?: string;
};

function jsonResponse(
  body: Record<string, unknown>,
  status = 200,
) {
  return new Response(
    JSON.stringify(body),
    {
      status,
      headers: jsonHeaders,
    },
  );
}

function bytesToHex(bytes: Uint8Array) {
  return Array.from(bytes)
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

function safeEqual(a: string, b: string) {
  if (a.length !== b.length) {
    return false;
  }

  let result = 0;

  for (let i = 0; i < a.length; i++) {
    result |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }

  return result === 0;
}

function isUnavailableInboundStarter(message: any) {
  return (
    message?.type === "unsupported" &&
    Array.isArray(message?.errors) &&
    message.errors.some(
      (error: any) =>
        Number(error?.code) === 131060,
    )
  );
}

async function linkConversationToCrm(
  connection: Connection,
  conversationId: string,
  crmResult: any,
) {
  const companyId =
    crmResult?.company_id ?? null;
  const opportunityId =
    crmResult?.opportunity_id ?? null;

  if (!companyId || !opportunityId) {
    console.warn(
      "CRM lead registration returned without link ids",
      {
        organizationId:
          connection.organization_id,
        conversationId,
      },
    );
    return;
  }

  const { error } = await supabase
    .from("whatsapp_conversations")
    .update({
      company_id: companyId,
      opportunity_id: opportunityId,
      updated_at:
        new Date().toISOString(),
    })
    .eq("id", conversationId)
    .eq(
      "organization_id",
      connection.organization_id,
    );

  if (error) {
    console.error(
      "Error linking WhatsApp conversation to CRM:",
      {
        organizationId:
          connection.organization_id,
        conversationId,
        code: error.code,
        message: error.message,
      },
    );
  }
}

async function registerPaidTrafficLead(
  connection: Connection,
  conversationId: string,
  message: any,
  waId: string,
  contactName: string,
) {
  const referral = message?.referral;

  if (!referral) {
    return false;
  }

  const cameFromMetaAd =
    referral?.source_type === "ad" ||
    Boolean(referral?.ctwa_clid) ||
    Boolean(referral?.source_id);

  if (!cameFromMetaAd) {
    return false;
  }

  const { data, error } = await supabase.rpc(
    "upsert_paid_traffic_lead",
    {
      p_organization_id:
        connection.organization_id,
      p_name: contactName || waId,
      p_whatsapp: waId,
    },
  );

  if (error) {
    console.error(
      "Error registering paid traffic lead:",
      {
        waId,
        code: error.code,
        message: error.message,
      },
    );
    return false;
  }

  await linkConversationToCrm(
    connection,
    conversationId,
    data,
  );

  console.log(
    "Paid traffic lead registered",
    {
      waId,
      sourceId:
        referral?.source_id ?? null,
      ctwaClid:
        referral?.ctwa_clid ?? null,
    },
  );

  return true;
}

function isEsadsDiagnosticStarter(message: any) {
  const text = String(textFromMessage(message) ?? "")
    .normalize("NFD").replace(/[\u0300-\u036f]/g,"").toLowerCase();
  return text.includes("diagnostico") &&
    text.includes("esads beauty") &&
    (text.includes("conclui") || text.includes("acabei de concluir")) &&
    (text.includes("consultoria") || text.includes("analise"));
}

async function registerDiagnosticLead(
  connection: Connection,
  conversationId: string,
  message: any,
  waId: string,
  contactName: string,
) {
  // Restrict the campaign-specific flow to the ESADS Beauty organization.
  const { data: org } = await supabase.from("organizations")
    .select("slug").eq("id",connection.organization_id).maybeSingle();
  if(org?.slug!=="esads-beauty" || !isEsadsDiagnosticStarter(message)) return false;

  const { data, error } = await supabase.rpc("upsert_whatsapp_inbound_lead",{
    p_organization_id:connection.organization_id,
    p_name:contactName || waId,
    p_whatsapp:waId,
  });
  if(error || !data?.company_id || !data?.opportunity_id) {
    console.error("Diagnostic lead CRM upsert failed",{conversationId,code:error?.code,message:error?.message});
    return false;
  }
  // New diagnostics enter Novo Lead; existing opportunities retain their stage.
  if(data.opportunity_created===true) {
    const {data:stage}=await supabase.from("pipeline_stages").select("id,pipeline_id")
      .eq("pipeline_id",data.pipeline_id).eq("is_active",true)
      .or("slug.eq.novo_lead,name.ilike.Novo Lead").limit(1).maybeSingle();
    if(stage?.id){
      const {error:stageError}=await supabase.from("opportunities")
        .update({stage_id:stage.id,source:"Diagnóstico ESADS Beauty"})
        .eq("id",data.opportunity_id).eq("organization_id",connection.organization_id)
        .eq("status","open").is("deleted_at",null);
      if(stageError) console.error("Diagnostic lead stage update failed",stageError.message);
    }
  }
  // Add the individual contact when a new company was created.
  if(data.company_created===true) {
    const {error:contactError}=await supabase.from("contacts").insert({
      organization_id:connection.organization_id,
      company_id:data.company_id,
      name:contactName || waId,
      whatsapp:waId,
      is_primary:true,
    });
    if(contactError) console.error("Diagnostic contact insert failed",contactError.message);
  }
  await linkConversationToCrm(connection,conversationId,data);
  // Update any pre-existing agent session to point to the active CRM records.
  await supabase.from("ai_agent_conversations")
    .update({company_id:data.company_id,opportunity_id:data.opportunity_id})
    .eq("organization_id",connection.organization_id)
    .eq("whatsapp_conversation_id",conversationId)
    .in("status",["active","qualified"]);
  return true;
}

async function registerUnavailableWhatsappLead(
  connection: Connection,
  conversationId: string,
  message: any,
  waId: string,
  contactName: string,
) {
  if (!isUnavailableInboundStarter(message)) {
    return false;
  }

  const { data: feature, error: featureError } =
    await supabase
      .from("organization_features")
      .select("enabled")
      .eq("organization_id", connection.organization_id)
      .eq("feature_key", "ai_commercial_assistant")
      .eq("enabled", true)
      .maybeSingle();

  if (featureError || feature?.enabled !== true) {
    if (featureError) {
      console.error(
        "Error checking commercial assistant feature for unavailable starter:",
        {
          organizationId: connection.organization_id,
          code: featureError.code,
          message: featureError.message,
        },
      );
    }

    return false;
  }

  const { data: agent, error: agentError } =
    await supabase
      .from("ai_agents")
      .select(
        "id,is_enabled,capabilities",
      )
      .eq(
        "organization_id",
        connection.organization_id,
      )
      .maybeSingle();

  if (
    agentError ||
    !agent ||
    !agent.is_enabled ||
    agent.capabilities?.respond_new_messages ===
      false
  ) {
    if (agentError) {
      console.error(
        "Error checking AI agent for unavailable WhatsApp starter:",
        {
          organizationId:
            connection.organization_id,
          code: agentError.code,
          message: agentError.message,
        },
      );
    }

    return false;
  }

  const { data, error } = await supabase.rpc(
    "upsert_whatsapp_inbound_lead",
    {
      p_organization_id:
        connection.organization_id,
      p_name: contactName || waId,
      p_whatsapp: waId,
    },
  );

  if (error) {
    console.error(
      "Error registering unavailable WhatsApp starter:",
      {
        organizationId:
          connection.organization_id,
        conversationId,
        waId,
        code: error.code,
        message: error.message,
      },
    );
    return false;
  }

  await linkConversationToCrm(
    connection,
    conversationId,
    data,
  );

  console.log(
    "Unavailable WhatsApp starter registered in CRM",
    {
      organizationId:
        connection.organization_id,
      conversationId,
      waId,
    },
  );

  return true;
}

async function verifyMetaSignature(
  body: string,
  signatureHeader: string | null,
) {
  if (!APP_SECRET || !signatureHeader) {
    return false;
  }

  if (!signatureHeader.startsWith("sha256=")) {
    return false;
  }

  const receivedSignature =
    signatureHeader.replace("sha256=", "");

  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(APP_SECRET),
    {
      name: "HMAC",
      hash: "SHA-256",
    },
    false,
    ["sign"],
  );

  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(body),
  );

  const expectedSignature =
    bytesToHex(new Uint8Array(signature));

  return safeEqual(
    receivedSignature,
    expectedSignature,
  );
}

function normalizePhone(value: unknown) {
  return String(value ?? "").replace(/\D/g, "");
}

function prospectingPhoneCandidates(value: unknown) {
  const raw = normalizePhone(value);
  const candidates = new Set<string>();

  if (!raw) {
    return [];
  }

  candidates.add(raw);

  let national = raw;

  if (
    raw.startsWith("55") &&
    (raw.length === 12 || raw.length === 13)
  ) {
    national = raw.slice(2);
    candidates.add(national);
  }

  if (
    national.startsWith("0") &&
    (national.length === 11 || national.length === 12)
  ) {
    national = national.slice(1);
    candidates.add(national);
  }

  if (
    national.length === 10 &&
    ["6", "7", "8", "9"].includes(national.charAt(2))
  ) {
    candidates.add(
      `${national.slice(0, 2)}9${national.slice(2)}`,
    );
  }

  if (
    national.length === 11 &&
    national.charAt(2) === "9"
  ) {
    candidates.add(
      `${national.slice(0, 2)}${national.slice(3)}`,
    );
  }

  return [...candidates];
}

function timestampToIso(value: unknown) {
  const unixTimestamp = Number(value);

  return Number.isFinite(unixTimestamp)
    ? new Date(unixTimestamp * 1000).toISOString()
    : new Date().toISOString();
}

function textFromMessage(message: any): string | null {
  const type = message?.type ?? "unknown";

  if (type === "text") {
    return message?.text?.body ?? null;
  }

  if (
    type === "image" ||
    type === "video" ||
    type === "document"
  ) {
    return message?.[type]?.caption ?? null;
  }

  if (type === "button") {
    return message?.button?.text ?? null;
  }

  if (type === "interactive") {
    return (
      message?.interactive?.button_reply?.title ??
      message?.interactive?.list_reply?.title ??
      null
    );
  }

  return null;
}

async function findConnection(
  phoneNumberId: string,
): Promise<Connection | null> {
  const {
    data,
    error,
  } = await supabase
    .from("whatsapp_connections")
    .select("id, organization_id, phone_number_id")
    .eq("phone_number_id", phoneNumberId)
    .eq("status", "active")
    .maybeSingle();

  if (error) {
    console.error(
      "Error finding WhatsApp connection:",
      error,
    );
    return null;
  }

  if (!data) {
    console.log(
      `No active WhatsApp connection found for phone_number_id ${phoneNumberId}`,
    );
    return null;
  }

  return data as Connection;
}

async function findOrCreateConversation(
  connection: Connection,
  waIdRaw: string,
  contactName: string | null,
  messageTimestamp: string,
): Promise<Conversation | null> {
  const waId = normalizePhone(waIdRaw);

  if (!waId) {
    return null;
  }

  const {
    data: existingConversation,
    error: conversationLookupError,
  } = await supabase
    .from("whatsapp_conversations")
    .select("id, contact_name")
    .eq(
      "organization_id",
      connection.organization_id,
    )
    .eq("wa_id", waId)
    .maybeSingle();

  if (conversationLookupError) {
    console.error(
      "Error finding conversation:",
      conversationLookupError,
    );
    return null;
  }

  if (!existingConversation) {
    const {
      data: newConversation,
      error: conversationInsertError,
    } = await supabase
      .from("whatsapp_conversations")
      .insert({
        organization_id:
          connection.organization_id,
        connection_id:
          connection.id,
        wa_id: waId,
        contact_name:
          contactName || waId,
        status: "open",
        last_message_at:
          messageTimestamp,
      })
      .select("id, contact_name")
      .single();

    if (
      conversationInsertError ||
      !newConversation
    ) {
      console.error(
        "Error creating conversation:",
        conversationInsertError,
      );
      return null;
    }

    return newConversation as Conversation;
  }

  const updatePayload: Record<string, unknown> = {
    connection_id: connection.id,
    last_message_at: messageTimestamp,
    status: "open",
    updated_at: new Date().toISOString(),
  };

  if (
    contactName &&
    contactName !== waId &&
    (
      !existingConversation.contact_name ||
      existingConversation.contact_name === waId
    )
  ) {
    updatePayload.contact_name = contactName;
  }

  const {
    error: conversationUpdateError,
  } = await supabase
    .from("whatsapp_conversations")
    .update(updatePayload)
    .eq(
      "id",
      existingConversation.id,
    );

  if (conversationUpdateError) {
    console.error(
      "Error updating conversation:",
      conversationUpdateError,
    );
  }

  return existingConversation as Conversation;
}

const WHATSAPP_MEDIA_BUCKET = "whatsapp-media";
const WHATSAPP_MEDIA_MAX_BYTES = 25 * 1024 * 1024;
const WHATSAPP_MEDIA_TYPES = new Set([
  "audio",
  "image",
  "sticker",
  "video",
  "document",
]);

type WhatsAppMediaDescriptor = {
  mediaId: string;
  mimeType: string | null;
  fileName: string | null;
  messageType: "audio" | "image" | "sticker" | "video" | "document";
};

function normalizeMediaMimeType(value: unknown) {
  const mime = String(value ?? "")
    .split(";")[0]
    .trim()
    .toLowerCase();

  return mime || null;
}

function messageMediaDescriptor(
  message: any,
): WhatsAppMediaDescriptor | null {
  const messageType = String(message?.type ?? "");

  if (!WHATSAPP_MEDIA_TYPES.has(messageType)) {
    return null;
  }

  const media = message?.[messageType];

  if (!media?.id) {
    return null;
  }

  return {
    mediaId: String(media.id),
    mimeType: normalizeMediaMimeType(media.mime_type),
    fileName:
      typeof media.filename === "string" && media.filename.trim()
        ? media.filename.trim()
        : null,
    messageType: messageType as WhatsAppMediaDescriptor["messageType"],
  };
}

function extensionForMedia(
  mimeType: string | null,
  messageType: WhatsAppMediaDescriptor["messageType"],
) {
  const extensions: Record<string, string> = {
    "image/jpeg": "jpg",
    "image/png": "png",
    "image/webp": "webp",
    "audio/ogg": "ogg",
    "audio/mpeg": "mp3",
    "audio/mp4": "m4a",
    "audio/aac": "aac",
    "audio/amr": "amr",
    "audio/opus": "opus",
    "video/mp4": "mp4",
    "video/3gpp": "3gp",
    "video/quicktime": "mov",
    "video/webm": "webm",
    "application/pdf": "pdf",
    "application/msword": "doc",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
    "application/vnd.ms-excel": "xls",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
    "application/vnd.ms-powerpoint": "ppt",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation": "pptx",
    "text/plain": "txt",
    "text/csv": "csv",
    "application/zip": "zip",
  };

  if (mimeType && extensions[mimeType]) {
    return extensions[mimeType];
  }

  if (messageType === "sticker") {
    return "webp";
  }

  if (messageType === "audio") {
    return "ogg";
  }

  if (messageType === "video") {
    return "mp4";
  }

  if (messageType === "document") {
    return "bin";
  }

  return "jpg";
}

function safeStorageSegment(value: string) {
  return value
    .replace(/[^a-zA-Z0-9._-]/g, "_")
    .slice(0, 180);
}

async function whatsappAccessToken(
  connection: Connection,
) {
  const secretResult = await supabase
    .from("whatsapp_connection_secrets")
    .select("access_token,token_expires_at")
    .eq("connection_id", connection.id)
    .maybeSingle();

  if (secretResult.error) {
    console.error(
      "Failed to load WhatsApp token for media",
      {
        connectionId: connection.id,
        organizationId: connection.organization_id,
        code: secretResult.error.code,
      },
    );
  }

  const token =
    secretResult.data?.access_token ??
    Deno.env.get("WHATSAPP_ACCESS_TOKEN") ??
    null;

  if (!token) {
    return null;
  }

  const tokenExpiresAt =
    secretResult.data?.token_expires_at ?? null;

  if (
    tokenExpiresAt &&
    new Date(tokenExpiresAt).getTime() <= Date.now()
  ) {
    console.error(
      "WhatsApp media skipped: token expired",
      {
        connectionId: connection.id,
        organizationId: connection.organization_id,
      },
    );
    return null;
  }

  return token;
}

async function persistWhatsAppMedia(
  connection: Connection,
  conversationId: string,
  externalMessageId: string,
  descriptor: WhatsAppMediaDescriptor,
) {
  const accessToken = await whatsappAccessToken(connection);

  if (!accessToken) {
    console.error(
      "WhatsApp media skipped: access token missing",
      {
        organizationId: connection.organization_id,
        conversationId,
        externalMessageId,
      },
    );
    return;
  }

  let mediaInfoResponse: Response;

  try {
    mediaInfoResponse = await fetch(
      `https://graph.facebook.com/v26.0/${encodeURIComponent(
        descriptor.mediaId,
      )}`,
      {
        headers: {
          Authorization: `Bearer ${accessToken}`,
        },
      },
    );
  } catch (error) {
    console.error(
      "WhatsApp media metadata request failed",
      {
        organizationId: connection.organization_id,
        conversationId,
        externalMessageId,
        error:
          error instanceof Error
            ? error.message
            : "network_error",
      },
    );
    return;
  }

  const mediaInfo = await mediaInfoResponse
    .json()
    .catch(() => ({})) as {
      url?: string;
      mime_type?: string;
      file_size?: number | string;
    };

  if (!mediaInfoResponse.ok || !mediaInfo.url) {
    console.error(
      "Meta rejected WhatsApp media metadata request",
      {
        organizationId: connection.organization_id,
        conversationId,
        externalMessageId,
        status: mediaInfoResponse.status,
      },
    );
    return;
  }

  const reportedSize = Number(mediaInfo.file_size ?? 0);

  if (
    Number.isFinite(reportedSize) &&
    reportedSize > WHATSAPP_MEDIA_MAX_BYTES
  ) {
    console.warn(
      "WhatsApp media skipped: file is larger than storage limit",
      {
        organizationId: connection.organization_id,
        conversationId,
        externalMessageId,
        reportedSize,
      },
    );
    return;
  }

  let mediaResponse: Response;

  try {
    mediaResponse = await fetch(mediaInfo.url, {
      headers: {
        Authorization: `Bearer ${accessToken}`,
      },
    });
  } catch (error) {
    console.error(
      "WhatsApp media download failed",
      {
        organizationId: connection.organization_id,
        conversationId,
        externalMessageId,
        error:
          error instanceof Error
            ? error.message
            : "network_error",
      },
    );
    return;
  }

  if (!mediaResponse.ok) {
    console.error(
      "WhatsApp media download returned non-2xx",
      {
        organizationId: connection.organization_id,
        conversationId,
        externalMessageId,
        status: mediaResponse.status,
      },
    );
    return;
  }

  const bytes = await mediaResponse.arrayBuffer();

  if (bytes.byteLength > WHATSAPP_MEDIA_MAX_BYTES) {
    console.warn(
      "WhatsApp media skipped after download: file is larger than storage limit",
      {
        organizationId: connection.organization_id,
        conversationId,
        externalMessageId,
        size: bytes.byteLength,
      },
    );
    return;
  }

  const mimeType =
    normalizeMediaMimeType(
      mediaInfo.mime_type ??
      mediaResponse.headers.get("content-type") ??
      descriptor.mimeType,
    ) ??
    descriptor.mimeType ??
    (descriptor.messageType === "sticker"
      ? "image/webp"
      : descriptor.messageType === "audio"
        ? "audio/ogg"
        : descriptor.messageType === "video"
          ? "video/mp4"
          : descriptor.messageType === "document"
            ? "application/octet-stream"
            : "image/jpeg");

  const extension = extensionForMedia(
    mimeType,
    descriptor.messageType,
  );

  const storagePath = [
    connection.organization_id,
    conversationId,
    `${safeStorageSegment(externalMessageId)}.${extension}`,
  ].join("/");

  const upload = await supabase.storage
    .from(WHATSAPP_MEDIA_BUCKET)
    .upload(storagePath, bytes, {
      contentType: mimeType,
      upsert: true,
    });

  if (upload.error) {
    console.error(
      "Failed to store WhatsApp media",
      {
        organizationId: connection.organization_id,
        conversationId,
        externalMessageId,
        message: upload.error.message,
      },
    );
    return;
  }

  const fileName =
    descriptor.fileName ??
    `${descriptor.messageType}.${extension}`;

  const update = await supabase
    .from("whatsapp_messages")
    .update({
      media_id: descriptor.mediaId,
      media_path: storagePath,
      media_mime_type: mimeType,
      media_file_name: fileName,
      media_size_bytes: bytes.byteLength,
    })
    .eq(
      "organization_id",
      connection.organization_id,
    )
    .eq(
      "external_message_id",
      externalMessageId,
    );

  if (update.error) {
    console.error(
      "Failed to link stored WhatsApp media to message",
      {
        organizationId: connection.organization_id,
        conversationId,
        externalMessageId,
        code: update.error.code,
      },
    );
  }
}

async function transcribeInboundAudio(
  connection: Connection,
  conversationId: string,
  message: any,
) {
  if (message?.type !== "audio") {
    return null;
  }

  const externalMessageId =
    String(message?.id ?? "").trim();

  if (!externalMessageId || !OPENAI_API_KEY) {
    return null;
  }

  const {
    data: storedMessage,
    error: storedMessageError,
  } = await supabase
    .from("whatsapp_messages")
    .select(
      "media_path,media_mime_type,media_file_name,media_transcript,media_transcription_status",
    )
    .eq(
      "organization_id",
      connection.organization_id,
    )
    .eq(
      "conversation_id",
      conversationId,
    )
    .eq(
      "external_message_id",
      externalMessageId,
    )
    .maybeSingle();

  if (storedMessageError || !storedMessage) {
    if (storedMessageError) {
      console.error(
        "Failed to load WhatsApp audio before transcription",
        {
          organizationId:
            connection.organization_id,
          conversationId,
          externalMessageId,
          code: storedMessageError.code,
        },
      );
    }

    return null;
  }

  const existingTranscript =
    String(
      storedMessage.media_transcript ?? "",
    ).trim();

  if (existingTranscript) {
    return existingTranscript;
  }

  const mediaPath =
    String(storedMessage.media_path ?? "").trim();

  if (!mediaPath) {
    return null;
  }

  await supabase
    .from("whatsapp_messages")
    .update({
      media_transcription_status:
        "processing",
    })
    .eq(
      "organization_id",
      connection.organization_id,
    )
    .eq(
      "external_message_id",
      externalMessageId,
    );

  const downloaded = await supabase.storage
    .from(WHATSAPP_MEDIA_BUCKET)
    .download(mediaPath);

  if (downloaded.error || !downloaded.data) {
    console.error(
      "Failed to download WhatsApp audio for transcription",
      {
        organizationId:
          connection.organization_id,
        conversationId,
        externalMessageId,
        message:
          downloaded.error?.message ?? null,
      },
    );

    await supabase
      .from("whatsapp_messages")
      .update({
        media_transcription_status:
          "failed",
      })
      .eq(
        "organization_id",
        connection.organization_id,
      )
      .eq(
        "external_message_id",
        externalMessageId,
      );

    return null;
  }

  const mimeType =
    normalizeMediaMimeType(
      storedMessage.media_mime_type ??
      downloaded.data.type,
    ) ??
    "audio/ogg";

  const extension =
    extensionForMedia(
      mimeType,
      "audio",
    );

  const fileName =
    String(
      storedMessage.media_file_name ??
      `audio.${extension}`,
    );

  const form = new FormData();
  form.set(
    "file",
    new File(
      [downloaded.data],
      fileName,
      { type: mimeType },
    ),
  );
  form.set(
    "model",
    "gpt-4o-mini-transcribe",
  );
  form.set("language", "pt");

  let transcriptionResponse: Response;

  try {
    transcriptionResponse = await fetch(
      "https://api.openai.com/v1/audio/transcriptions",
      {
        method: "POST",
        headers: {
          Authorization:
            `Bearer ${OPENAI_API_KEY}`,
        },
        body: form,
      },
    );
  } catch (error) {
    console.error(
      "OpenAI audio transcription request failed",
      {
        organizationId:
          connection.organization_id,
        conversationId,
        externalMessageId,
        error:
          error instanceof Error
            ? error.message
            : "network_error",
      },
    );

    await supabase
      .from("whatsapp_messages")
      .update({
        media_transcription_status:
          "failed",
      })
      .eq(
        "organization_id",
        connection.organization_id,
      )
      .eq(
        "external_message_id",
        externalMessageId,
      );

    return null;
  }

  const transcriptionPayload =
    await transcriptionResponse
      .json()
      .catch(() => ({})) as {
        text?: string;
        error?: {
          message?: string;
        };
      };

  const transcript =
    String(
      transcriptionPayload.text ?? "",
    ).trim();

  if (
    !transcriptionResponse.ok ||
    !transcript
  ) {
    console.error(
      "OpenAI audio transcription failed",
      {
        organizationId:
          connection.organization_id,
        conversationId,
        externalMessageId,
        status:
          transcriptionResponse.status,
        message:
          transcriptionPayload.error?.message ??
          null,
      },
    );

    await supabase
      .from("whatsapp_messages")
      .update({
        media_transcription_status:
          "failed",
      })
      .eq(
        "organization_id",
        connection.organization_id,
      )
      .eq(
        "external_message_id",
        externalMessageId,
      );

    return null;
  }

  const {
    error: transcriptUpdateError,
  } = await supabase
    .from("whatsapp_messages")
    .update({
      media_transcript:
        transcript,
      media_transcription_status:
        "completed",
      text_body:
        transcript,
    })
    .eq(
      "organization_id",
      connection.organization_id,
    )
    .eq(
      "external_message_id",
      externalMessageId,
    );

  if (transcriptUpdateError) {
    console.error(
      "Failed to save WhatsApp audio transcription",
      {
        organizationId:
          connection.organization_id,
        conversationId,
        externalMessageId,
        code:
          transcriptUpdateError.code,
      },
    );
  }

  return transcript;
}

async function saveMessage(
  connection: Connection,
  conversationId: string,
  message: any,
  direction: "inbound" | "outbound",
) {
  const externalMessageId = message?.id;

  if (!externalMessageId) {
    return false;
  }

  const messageType =
    message?.type ?? "unknown";

  const messageTimestamp =
    timestampToIso(message?.timestamp);

  const mediaDescriptor =
    messageMediaDescriptor(message);

  const {
    error: messageInsertError,
  } = await supabase
    .from("whatsapp_messages")
    .insert({
      organization_id:
        connection.organization_id,
      conversation_id:
        conversationId,
      external_message_id:
        externalMessageId,
      direction,
      message_type:
        messageType,
      text_body:
        textFromMessage(message),
      message_timestamp:
        messageTimestamp,
      raw_payload:
        message,
      media_id:
        mediaDescriptor?.mediaId ?? null,
      media_mime_type:
        mediaDescriptor?.mimeType ?? null,
      media_file_name:
        mediaDescriptor?.fileName ?? null,
      reply_to_external_message_id:
        typeof message?.context?.id === "string"
          ? message.context.id
          : null,
      delivery_status:
        direction === "outbound"
          ? "sent"
          : null,
    });

  if (messageInsertError) {
    if (
      messageInsertError.code === "23505"
    ) {
      console.log(
        "Duplicate WhatsApp message ignored",
        {
          externalMessageId,
          direction,
        },
      );

      return false;
    }

    console.error(
      "Error saving WhatsApp message:",
      {
        externalMessageId,
        direction,
        code: messageInsertError.code,
      },
    );

    return false;
  }

  if (mediaDescriptor) {
    await persistWhatsAppMedia(
      connection,
      conversationId,
      externalMessageId,
      mediaDescriptor,
    );
  }

  return true;
}

async function getLatestAiConversationState(
  organizationId: string,
  whatsappConversationId: string,
) {
  const { data, error } = await supabase
    .from("ai_agent_conversations")
    .select(
      "id,status,last_ai_message_at,round_started_at",
    )
    .eq("organization_id", organizationId)
    .eq(
      "whatsapp_conversation_id",
      whatsappConversationId,
    )
    .order("created_at", {
      ascending: false,
    })
    .limit(1)
    .maybeSingle();

  if (error) {
    console.error(
      "Error loading latest AI conversation state:",
      {
        organizationId,
        whatsappConversationId,
        code: error.code,
        message: error.message,
      },
    );

    return null;
  }

  return data;
}

async function shouldSkipAiAutomation(
  organizationId: string,
  whatsappConversationId: string,
) {
  const { data, error } = await supabase
    .from("ai_agent_conversations")
    .select("status")
    .eq("organization_id", organizationId)
    .eq(
      "whatsapp_conversation_id",
      whatsappConversationId,
    )
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  if (error) {
    console.error(
      "Error checking AI conversation status:",
      {
        organizationId,
        whatsappConversationId,
        code: error.code,
        message: error.message,
      },
    );

    // Na dúvida, nunca enviar mensagem automática.
    return true;
  }

  return (
    data?.status === "handoff" ||
    data?.status === "paused" ||
    data?.status === "closed"
  );
}

async function getAiCrmRouting(
  organizationId: string,
  whatsappConversationId: string,
) {
  const { data: feature, error: featureError } = await supabase
    .from("organization_features")
    .select("enabled")
    .eq("organization_id", organizationId)
    .eq("feature_key", "ai_commercial_assistant")
    .eq("enabled", true)
    .maybeSingle();

  if (featureError || feature?.enabled !== true) {
    if (featureError) {
      console.error("Error checking commercial assistant feature:", {
        organizationId,
        code: featureError.code,
        message: featureError.message,
      });
    }

    return {
      allowed: false,
      stage: "blocked",
      opportunityId: null as string | null,
    };
  }

  const { data: agent, error: agentError } = await supabase
    .from("ai_agents")
    .select("id,is_enabled,crm_config")
    .eq("organization_id", organizationId)
    .maybeSingle();

  if (agentError || !agent || !agent.is_enabled) {
    if (agentError) {
      console.error("Error loading AI CRM routing config:", {
        organizationId,
        code: agentError.code,
        message: agentError.message,
      });
    }

    return {
      allowed: false,
      stage: "blocked",
      opportunityId: null as string | null,
    };
  }

  const crmConfig = agent.crm_config ?? {};

  const awaitingStageId =
    crmConfig.awaiting_qualification_stage_id;

  const qualificationStageId =
    crmConfig.qualification_stage_id;

  const qualifiedStageId =
    crmConfig.qualified_stage_id;

  if (
    !awaitingStageId ||
    !qualificationStageId ||
    !qualifiedStageId
  ) {
    console.warn("AI CRM routing config incomplete", {
      organizationId,
      agentId: agent.id,
    });

    return {
      allowed: false,
      stage: "blocked",
      opportunityId: null as string | null,
    };
  }

  const {
    data: whatsappConversation,
    error: whatsappConversationError,
  } = await supabase
    .from("whatsapp_conversations")
    .select("opportunity_id,company_id,wa_id,contact_name")
    .eq("id", whatsappConversationId)
    .eq("organization_id", organizationId)
    .maybeSingle();

  if (whatsappConversationError || !whatsappConversation) {
    console.error("Error loading WhatsApp conversation for AI CRM routing:", {
      organizationId,
      whatsappConversationId,
      code: whatsappConversationError?.code ?? null,
      message: whatsappConversationError?.message ?? null,
    });
    return { allowed: false, stage: "blocked", opportunityId: null as string | null };
  }

  // Cadastro automático SOMENTE quando autorizado no CRM desta organização.
  // Evita que novas conversas orgânicas fiquem sem oportunidade e sejam
  // bloqueadas pelo roteamento da assistente comercial.
  let linkedOpportunityId: string | null =
    whatsappConversation.opportunity_id ?? null;

  if (!linkedOpportunityId &&
      crmConfig.auto_create_whatsapp_opportunity === true &&
      typeof whatsappConversation.wa_id === "string" &&
      whatsappConversation.wa_id.trim()) {
    const { data: lead, error: leadError } = await supabase.rpc(
      "upsert_whatsapp_inbound_lead",
      {
        p_organization_id: organizationId,
        p_name: whatsappConversation.contact_name || whatsappConversation.wa_id,
        p_whatsapp: whatsappConversation.wa_id,
      },
    );

    if (leadError || !lead?.opportunity_id) {
      console.error("AI automatic WhatsApp lead registration failed", {
        organizationId,
        whatsappConversationId,
        code: leadError?.code ?? null,
        message: leadError?.message ?? null,
      });
      return { allowed: false, stage: "blocked", opportunityId: null as string | null };
    }

    // Confirma o vínculo antes de encaminhar a mensagem para a IA.
    const { error: linkError } = await supabase
      .from("whatsapp_conversations")
      .update({
        company_id: lead.company_id,
        opportunity_id: lead.opportunity_id,
        updated_at: new Date().toISOString(),
      })
      .eq("id", whatsappConversationId)
      .eq("organization_id", organizationId)
      .is("opportunity_id", null);

    if (linkError) {
      console.error("AI WhatsApp opportunity link failed", {
        organizationId,
        whatsappConversationId,
        code: linkError.code,
      });
      return { allowed: false, stage: "blocked", opportunityId: null as string | null };
    }

    // Em uma execução concorrente, outra mensagem pode ter feito o vínculo.
    const { data: linkedConversation, error: linkedError } = await supabase
      .from("whatsapp_conversations")
      .select("opportunity_id")
      .eq("id", whatsappConversationId)
      .eq("organization_id", organizationId)
      .maybeSingle();

    if (linkedError || !linkedConversation?.opportunity_id) {
      return { allowed: false, stage: "blocked", opportunityId: null as string | null };
    }

    linkedOpportunityId = linkedConversation.opportunity_id;
    console.log("AI WhatsApp opportunity linked", {
      organizationId,
      whatsappConversationId,
      opportunityId: linkedOpportunityId,
    });
  }

  if (!linkedOpportunityId) {
    console.log("AI CRM routing skipped: conversation has no opportunity", {
      organizationId,
      whatsappConversationId,
    });
    return { allowed: false, stage: "blocked", opportunityId: null as string | null };
  }

  const { data: opportunity, error: opportunityError } =
    await supabase
      .from("opportunities")
      .select("id,stage_id,status")
      .eq("id", linkedOpportunityId)
      .eq("organization_id", organizationId)
      .maybeSingle();

  if (
    opportunityError ||
    !opportunity ||
    opportunity.status !== "open"
  ) {
    if (opportunityError) {
      console.error("Error loading opportunity for AI CRM routing:", {
        organizationId,
        opportunityId: linkedOpportunityId,
        code: opportunityError.code,
        message: opportunityError.message,
      });
    }

    return {
      allowed: false,
      stage: "blocked",
      opportunityId:
        linkedOpportunityId as string,
    };
  }

  // Only the ESADS diagnostic sales flow may start AI qualification from Novo Lead.
  const {data:initialStage}=await supabase.from("pipeline_stages")
    .select("slug,pipeline_id").eq("id",opportunity.stage_id).maybeSingle();
  const {data:salesOrg}=await supabase.from("organizations")
    .select("slug").eq("id",organizationId).maybeSingle();
  if(salesOrg?.slug==="esads-beauty" &&
    initialStage?.slug==="novo_lead") {
    return {allowed:true,stage:"awaiting",opportunityId:opportunity.id as string};
  }

  if (opportunity.stage_id === awaitingStageId) {
    return {
      allowed: true,
      stage: "awaiting",
      opportunityId: opportunity.id as string,
    };
  }

  if (opportunity.stage_id === qualificationStageId) {
    return {
      allowed: true,
      stage: "qualifying",
      opportunityId: opportunity.id as string,
    };
  }

  if (opportunity.stage_id === qualifiedStageId) {
    return {
      allowed: false,
      stage: "qualified",
      opportunityId: opportunity.id as string,
    };
  }

  return {
    allowed: false,
    stage: "blocked",
    opportunityId: opportunity.id as string,
  };
}


async function getLinkedOpportunityId(
  organizationId: string,
  whatsappConversationId: string,
) {
  const {
    data,
    error,
  } = await supabase
    .from("whatsapp_conversations")
    .select("opportunity_id")
    .eq("id", whatsappConversationId)
    .eq("organization_id", organizationId)
    .maybeSingle();

  if (error) {
    console.error(
      "Error checking linked opportunity before prospecting fallback:",
      {
        organizationId,
        whatsappConversationId,
        code: error.code,
        message: error.message,
      },
    );

    return null;
  }

  return data?.opportunity_id
    ? String(data.opportunity_id)
    : null;
}

async function getAiProspectingRouting(
  organizationId: string,
  waId: string,
) {
  const {
    data: feature,
    error: featureError,
  } = await supabase
    .from("organization_features")
    .select("enabled")
    .eq("organization_id", organizationId)
    .eq("feature_key", "prospecting_agent")
    .eq("enabled", true)
    .maybeSingle();

  if (featureError) {
    console.error(
      "Error checking prospecting feature for AI routing:",
      {
        organizationId,
        code: featureError.code,
        message: featureError.message,
      },
    );

    return {
      allowed: false,
      stage: "blocked",
      leadId: null as string | null,
      previousStatus: null as string | null,
    };
  }

  if (feature?.enabled !== true) {
    return {
      allowed: false,
      stage: "blocked",
      leadId: null as string | null,
      previousStatus: null as string | null,
    };
  }

  const {
    data: agent,
    error: agentError,
  } = await supabase
    .from("ai_agents")
    .select("id,is_enabled")
    .eq("organization_id", organizationId)
    .maybeSingle();

  if (
    agentError ||
    !agent ||
    agent.is_enabled !== true
  ) {
    if (agentError) {
      console.error(
        "Error checking AI agent for prospecting routing:",
        {
          organizationId,
          code: agentError.code,
          message: agentError.message,
        },
      );
    }

    return {
      allowed: false,
      stage: "blocked",
      leadId: null as string | null,
      previousStatus: null as string | null,
    };
  }

  const candidates =
    prospectingPhoneCandidates(waId);

  if (candidates.length === 0) {
    return {
      allowed: false,
      stage: "blocked",
      leadId: null as string | null,
      previousStatus: null as string | null,
    };
  }

  const {
    data: lead,
    error: leadError,
  } = await supabase
    .from("prospecting_leads")
    .select("id,status")
    .eq("organization_id", organizationId)
    .in("whatsapp", candidates)
    .in("status", [
      "message_sent",
      "replied",
      "in_conversation",
      "opportunity",
    ])
    .order("updated_at", {
      ascending: false,
    })
    .limit(1)
    .maybeSingle();

  if (leadError) {
    console.error(
      "Error finding prospecting lead for AI routing:",
      {
        organizationId,
        waId,
        candidates,
        code: leadError.code,
        message: leadError.message,
      },
    );

    return {
      allowed: false,
      stage: "blocked",
      leadId: null as string | null,
      previousStatus: null as string | null,
    };
  }

  if (!lead) {
    return {
      allowed: false,
      stage: "blocked",
      leadId: null as string | null,
      previousStatus: null as string | null,
    };
  }

  const previousStatus =
    String(lead.status ?? "");

  if (previousStatus === "message_sent") {
    const now = new Date().toISOString();

    const { error: statusError } =
      await supabase
        .from("prospecting_leads")
        .update({
          status: "replied",
          updated_at: now,
        })
        .eq("id", lead.id)
        .eq("organization_id", organizationId)
        .eq("status", "message_sent");

    if (statusError) {
      console.error(
        "Failed to mark prospecting lead as replied:",
        {
          organizationId,
          leadId: lead.id,
          code: statusError.code,
          message: statusError.message,
        },
      );

      return {
        allowed: false,
        stage: "blocked",
        leadId: null as string | null,
        previousStatus,
      };
    }
  }

  return {
    allowed: true,
    stage:
      previousStatus === "message_sent"
        ? "replied"
        : previousStatus,
    leadId: lead.id as string,
    previousStatus,
  };
}

async function sendAiWhatsAppMessage(
  connection: Connection,
  conversationId: string,
  waId: string,
  text: string,
) {
  const cleanText = text.trim();

  if (!cleanText) {
    return false;
  }

  const secretResult = await supabase
    .from("whatsapp_connection_secrets")
    .select("access_token,token_expires_at")
    .eq("connection_id", connection.id)
    .maybeSingle();

  if (secretResult.error) {
    console.error(
      "Failed to load WhatsApp token for AI reply",
      {
        connectionId: connection.id,
        organizationId: connection.organization_id,
        code: secretResult.error.code,
      },
    );
  }

  let accessToken =
    secretResult.data?.access_token ?? null;

  if (!accessToken) {
    accessToken =
      Deno.env.get("WHATSAPP_ACCESS_TOKEN") ?? null;
  }

  if (!accessToken) {
    console.error(
      "AI reply skipped: WhatsApp access token missing",
      {
        connectionId: connection.id,
        organizationId: connection.organization_id,
      },
    );

    return false;
  }

  const tokenExpiresAt =
    secretResult.data?.token_expires_at ?? null;

  if (
    tokenExpiresAt &&
    new Date(tokenExpiresAt).getTime() <= Date.now()
  ) {
    console.error(
      "AI reply skipped: WhatsApp token expired",
      {
        connectionId: connection.id,
        organizationId: connection.organization_id,
      },
    );

    return false;
  }

  let metaResponse: Response;

  try {
    metaResponse = await fetch(
      `https://graph.facebook.com/v26.0/${encodeURIComponent(
        connection.phone_number_id,
      )}/messages`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          messaging_product: "whatsapp",
          recipient_type: "individual",
          to: waId,
          type: "text",
          text: {
            preview_url: false,
            body: cleanText.slice(0, 4096),
          },
        }),
      },
    );
  } catch (error) {
    console.error(
      "AI WhatsApp send request failed",
      {
        conversationId,
        organizationId: connection.organization_id,
        error:
          error instanceof Error
            ? error.message
            : "network_error",
      },
    );

    return false;
  }

  const providerPayload = await metaResponse
    .json()
    .catch(() => ({})) as {
      messages?: Array<{ id?: string }>;
      error?: {
        code?: number;
        error_subcode?: number;
        message?: string;
      };
    };

  if (!metaResponse.ok) {
    console.error(
      "Meta rejected AI WhatsApp reply",
      {
        conversationId,
        organizationId: connection.organization_id,
        status: metaResponse.status,
        providerCode: providerPayload.error?.code,
        providerSubcode:
          providerPayload.error?.error_subcode,
      },
    );

    return false;
  }

  const externalMessageId =
    providerPayload.messages?.[0]?.id;

  if (!externalMessageId) {
    console.error(
      "AI WhatsApp reply missing message id",
      {
        conversationId,
        organizationId: connection.organization_id,
      },
    );

    return false;
  }

  const sentAt = new Date().toISOString();

  const { error: saveError } = await supabase
    .from("whatsapp_messages")
    .insert({
      organization_id: connection.organization_id,
      conversation_id: conversationId,
      external_message_id: externalMessageId,
      direction: "outbound",
      message_type: "text",
      text_body: cleanText.slice(0, 4096),
      message_timestamp: sentAt,
      raw_payload: {
        messages: [
          {
            id: externalMessageId,
          },
        ],
        source: "ai_agent",
      },
    });

  if (
    saveError &&
    saveError.code !== "23505"
  ) {
    console.error(
      "Failed to persist AI WhatsApp reply",
      {
        conversationId,
        organizationId: connection.organization_id,
        code: saveError.code,
      },
    );
  }

  const { error: updateError } = await supabase
    .from("whatsapp_conversations")
    .update({
      last_message_at: sentAt,
      updated_at: sentAt,
    })
    .eq("id", conversationId)
    .eq(
      "organization_id",
      connection.organization_id,
    );

  if (updateError) {
    console.error(
      "Failed to update conversation after AI reply",
      {
        conversationId,
        organizationId: connection.organization_id,
        code: updateError.code,
      },
    );
  }

  return true;
}

async function cancelPendingAiFollowups(
  organizationId: string,
  whatsappConversationId: string,
  reason: string,
) {
  const now = new Date().toISOString();

  const { error } = await supabase
    .from("ai_agent_followups")
    .update({
      status: "cancelled",
      cancelled_at: now,
      error_message: reason,
      updated_at: now,
    })
    .eq("organization_id", organizationId)
    .eq(
      "whatsapp_conversation_id",
      whatsappConversationId,
    )
    .eq("status", "pending");

  if (
    error &&
    error.code !== "42P01"
  ) {
    console.error(
      "Failed to cancel pending AI follow-ups",
      {
        organizationId,
        whatsappConversationId,
        reason,
        code: error.code,
        message: error.message,
      },
    );
  }
}

function randomMinutes(
  minValue: unknown,
  maxValue: unknown,
  fallbackMin: number,
  fallbackMax: number,
) {
  const min = Number(minValue);
  const max = Number(maxValue);

  const safeMin =
    Number.isFinite(min) ? min : fallbackMin;

  const safeMax =
    Number.isFinite(max) ? max : fallbackMax;

  const lower = Math.max(
    1,
    Math.min(safeMin, safeMax),
  );

  const upper = Math.max(
    lower,
    Math.max(safeMin, safeMax),
  );

  return Math.round(
    lower +
      Math.random() * (upper - lower),
  );
}

async function scheduleAiFollowups(
  connection: Connection,
  whatsappConversationId: string,
  roundKey: string,
  sourceLeadMessageAt: string,
  sourceAiMessageAt: string,
) {
  const { data: agent, error: agentError } =
    await supabase
      .from("ai_agents")
      .select(
        "id,is_enabled,behavior_config,capabilities",
      )
      .eq(
        "organization_id",
        connection.organization_id,
      )
      .maybeSingle();

  if (
    agentError ||
    !agent ||
    agent.is_enabled !== true ||
    agent.capabilities?.follow_up_leads !== true
  ) {
    return;
  }

  const { data: aiConversation } =
    await supabase
      .from("ai_agent_conversations")
      .select("id,status")
      .eq(
        "organization_id",
        connection.organization_id,
      )
      .eq(
        "whatsapp_conversation_id",
        whatsappConversationId,
      )
      .order("created_at", {
        ascending: false,
      })
      .limit(1)
      .maybeSingle();

  if (
    !aiConversation ||
    !["active", "qualified"].includes(
      String(aiConversation.status ?? ""),
    )
  ) {
    return;
  }

  const behavior =
    agent.behavior_config ?? {};

  const firstDelay = randomMinutes(
    behavior.followup_first_min_minutes,
    behavior.followup_first_max_minutes,
    120,
    180,
  );

  const firstDue = new Date(
    new Date(sourceAiMessageAt).getTime() +
      firstDelay * 60_000,
  );

  /*
   * Agendamos somente o primeiro follow-up da rodada.
   * O segundo é criado apenas depois que o primeiro for realmente enviado.
   * Assim, se o worker atrasar ou ficar indisponível, dois follow-ups vencidos
   * nunca são disparados em sequência.
   */
  const { error } = await supabase
    .from("ai_agent_followups")
    .upsert(
      {
        organization_id:
          connection.organization_id,
        agent_id: agent.id,
        ai_conversation_id:
          aiConversation.id,
        whatsapp_conversation_id:
          whatsappConversationId,
        round_key: roundKey,
        sequence: 1,
        source_lead_message_at:
          sourceLeadMessageAt,
        source_ai_message_at:
          sourceAiMessageAt,
        due_at: firstDue.toISOString(),
        status: "pending",
        metadata: {
          delay_minutes: firstDelay,
        },
      },
      {
        onConflict:
          "ai_conversation_id,round_key,sequence",
        ignoreDuplicates: true,
      },
    );

  if (
    error &&
    error.code !== "42P01"
  ) {
    console.error(
      "Failed to schedule AI follow-ups",
      {
        organizationId:
          connection.organization_id,
        whatsappConversationId,
        roundKey,
        code: error.code,
        message: error.message,
      },
    );
  }
}

async function convertProspectingReplyToCrm(
  connection: Connection,
  conversation: Conversation,
  waId: string,
) {
  const normalizedWaId = normalizePhone(waId);

  if (!normalizedWaId) {
    return;
  }

  const { data, error } = await supabase.rpc(
    "convert_prospecting_reply_to_crm",
    {
      p_organization_id: connection.organization_id,
      p_whatsapp_conversation_id: conversation.id,
      p_wa_id: normalizedWaId,
    },
  );

  if (error) {
    console.error(
      "Failed to convert prospecting reply to CRM opportunity",
      {
        organizationId: connection.organization_id,
        conversationId: conversation.id,
        waId: normalizedWaId,
        code: error.code,
        message: error.message,
      },
    );

    return;
  }

  const result = data as Record<string, any> | null;

  if (!result?.converted) {
    return;
  }

  console.log(
    "Prospecting reply converted to CRM opportunity",
    {
      organizationId: connection.organization_id,
      conversationId: conversation.id,
      prospectingLeadId: result.prospecting_lead_id ?? null,
      companyId: result.company_id ?? null,
      opportunityId: result.opportunity_id ?? null,
      companyCreated: result.company_created ?? false,
      opportunityCreated: result.opportunity_created ?? false,
      stageChanged: result.stage_changed ?? false,
    },
  );
}

/**
 * Proteção para abordagens iniciadas pela equipe: não deixar duas assistentes
 * responderem uma à outra. Mensagens continuam salvas na caixa de entrada.
 * Sem certeza sobre a origem, não desativamos o atendimento receptivo.
 */
async function shouldHoldEsadsProspectingForHuman(
  organizationId: string,
  conversationId: string,
  inboundText: string,
): Promise<boolean> {
  if (organizationId !== "c6ee7876-c88b-4419-abba-b2ed4cc54257") {
    return false;
  }

  const { data: history, error } = await supabase
    .from("whatsapp_messages")
    .select("direction,text_body")
    .eq("organization_id", organizationId)
    .eq("conversation_id", conversationId)
    .order("message_timestamp", { ascending: true })
    .limit(30);

  if (error || !history) {
    console.error("Unable to verify prospecting conversation origin", {
      organizationId, conversationId, code: error?.code,
    });
    return true; // Fail closed for this organization.
  }

  const firstMessage = history[0];
  if (firstMessage?.direction === "outbound") {
    return true; // A ESADS iniciou a abordagem.
  }

  // Respostas típicas de automações de clínicas; só segurar se houver
  // evidência de oferta/atendimento de procedimento (não por saudação).
  const lower = inboundText.toLocaleLowerCase("pt-BR");
  const clinicOffer = /(?:massagem|procedimento|botox|limpeza de pele|seca barriga|drenagem|sess[oõ]es?|tratamento est[eé]tico)/i.test(lower);
  const serviceIntake = /(?:qual (?:é )?o (?:seu|teu) objetivo|te indicar a melhor op[cç][aã]o|j[aá] te passo (?:o |certinho o )?valor|que bom receber (?:sua|tua) mensagem|se interessou em fazer|quer agendar)/i.test(lower);
  return clinicOffer && serviceIntake;
}

async function routeHybridProspecting(
 connection: Connection, conversation: Conversation, message: any, waId: string,
): Promise<"automatic"|"review"|"legacy"> {
 if(connection.organization_id!=="c6ee7876-c88b-4419-abba-b2ed4cc54257")return "legacy";
 const {data: settings,error: settingsError}=await supabase.from("prospecting_agent_settings")
   .select("enabled,automation_mode").eq("organization_id",connection.organization_id).maybeSingle();
 if(settingsError||settings?.enabled!==true)return "legacy";
 const {data: history,error: historyError}=await supabase.from("whatsapp_messages")
  .select("direction,text_body").eq("organization_id",connection.organization_id)
  .eq("conversation_id",conversation.id).order("message_timestamp",{ascending:true}).limit(30);
 if(historyError||!history)return "review";
 const firstOutbound=history[0]?.direction==="outbound";
 const candidates=prospectingPhoneCandidates(waId);
 const {data: lead,error:leadError}=candidates.length?await supabase.from("prospecting_leads")
  .select("id,status").eq("organization_id",connection.organization_id)
  .in("whatsapp",candidates).in("status",["message_sent","replied","in_conversation","opportunity"])
  .limit(1).maybeSingle():{data:null,error:null};
 if(leadError)return "review";
 if(!lead&&!firstOutbound)return "legacy"; // inbound normal: Regina Comercial
 const {data: linked,error:linkedError}=await supabase.from("whatsapp_conversations")
  .select("opportunity_id").eq("id",conversation.id).eq("organization_id",connection.organization_id).maybeSingle();
 if(linkedError)return "review";
 // Um prospect criado no CRM anteriormente ainda é prospect. Sem registro
 // explícito, uma oportunidade vinculada não deve ser reclassificada.
 if(!lead&&linked?.opportunity_id)return "review";
 const text=String(textFromMessage(message)??"").trim();
 const robot=/(?:ol[aá].{0,70}(?:atendimento|bem.vind|receber sua mensagem)|qual (?:[eé] )?o (?:seu|teu) objetivo|te indicar a melhor op[cç][aã]o|j[aá] te passo.{0,30}valor|quer agendar|promo[cç][aã]o|sess[oõ]es?|(?:massagem|procedimento|botox|drenagem).{0,90}(?:r\$|valor|agend))/i.test(text);
 const safe=Boolean(lead)&&firstOutbound&&text.length>1&&text.length<=260
    && !robot && !/https?:\/\/|www\.|(?:^|\s)(?:menu|op[cç][oõ]es|digite [0-9]|responda com|atendimento autom[aá]tico)/i.test(text);
 if(settings.automation_mode==="approval"||!safe)return "review";
 return "automatic";
}
async function holdProspectingForReview(
 connection: Connection, conversation: Conversation, message: any, reason: string,
){
 const id=String(message?.id??"").trim();
 if(!id)return;
 const {error}=await supabase.from("prospecting_agent_reviews").upsert({
  organization_id:connection.organization_id,whatsapp_conversation_id:conversation.id,
  inbound_external_message_id:id,inbound_text:String(textFromMessage(message)??"").slice(0,4096),reason,status:"pending",
 },{onConflict:"organization_id,whatsapp_conversation_id,inbound_external_message_id",ignoreDuplicates:true});
 if(error)console.error("prospecting_review_enqueue_failed",{code:error.code,conversationId:conversation.id});
}

async function processAiAgentMessage(
  connection: Connection,
  conversation: Conversation,
  message: any,
  waId: string,
  forcedProspecting = false,
) {
  const directInboundText =
    textFromMessage(message)?.trim();

  const transcribedAudioText =
    !directInboundText &&
    message?.type === "audio"
      ? (
          await transcribeInboundAudio(
            connection,
            conversation.id,
            message,
          )
        )?.trim()
      : "";

  const inboundText =
    directInboundText ||
    transcribedAudioText ||
    (
      isUnavailableInboundStarter(message)
        ? "Olá, vim pelo WhatsApp."
        : ""
    );

  if (!inboundText) {
    return;
  }

  if (!AI_AGENT_INTERNAL_SECRET) {
    console.warn(
      "AI agent skipped: AI_AGENT_INTERNAL_SECRET missing",
    );
    return;
  }

  /*
   * Delay natural da Assistente Comercial.
   *
   * Aguarda entre 7 e 14 segundos antes de responder.
   * Se uma nova mensagem inbound chegar nesse período,
   * esta execução é abandonada e a mensagem mais recente assume.
   */
  const currentExternalMessageId =
    String(message?.id ?? "").trim();

  if (!currentExternalMessageId) {
    console.warn(
      "AI agent skipped: inbound message id missing",
      {
        organizationId: connection.organization_id,
        conversationId: conversation.id,
      },
    );

    return;
  }

  const responseDelayMs =
    7000 + Math.floor(Math.random() * 7001);

  console.log(
    "AI natural response delay started",
    {
      organizationId: connection.organization_id,
      conversationId: conversation.id,
      externalMessageId: currentExternalMessageId,
      delayMs: responseDelayMs,
    },
  );

  await new Promise((resolve) =>
    setTimeout(resolve, responseDelayMs)
  );

  const {
    data: latestInboundMessage,
    error: latestInboundMessageError,
  } = await supabase
    .from("whatsapp_messages")
    .select("external_message_id,message_timestamp")
    .eq(
      "organization_id",
      connection.organization_id,
    )
    .eq(
      "conversation_id",
      conversation.id,
    )
    .eq("direction", "inbound")
    .order("message_timestamp", {
      ascending: false,
    })
    .limit(1)
    .maybeSingle();

  if (latestInboundMessageError) {
    console.error(
      "Failed to verify latest inbound message before AI response",
      {
        organizationId: connection.organization_id,
        conversationId: conversation.id,
        code: latestInboundMessageError.code,
        message: latestInboundMessageError.message,
      },
    );

    return;
  }

  if (
    latestInboundMessage?.external_message_id !==
    currentExternalMessageId
  ) {
    console.log(
      "AI response skipped because a newer inbound message arrived",
      {
        organizationId: connection.organization_id,
        conversationId: conversation.id,
        currentExternalMessageId,
        latestExternalMessageId:
          latestInboundMessage?.external_message_id ??
          null,
      },
    );

    return;
  }

  const {data:manualAssignment,error:assignmentLookupError}=await supabase
    .from("crm_ai_assignments").select("assistant_type,automation_status")
    .eq("organization_id",connection.organization_id)
    .eq("whatsapp_conversation_id",conversation.id)
    .order("updated_at",{ascending:false}).limit(1).maybeSingle();
  if(assignmentLookupError){
    console.error("AI assignment routing failed",{code:assignmentLookupError.code,conversationId:conversation.id});
    return;
  }
  if(manualAssignment && (manualAssignment.assistant_type==="human" || manualAssignment.automation_status!=="active")){
    console.log("AI skipped: automation paused or under human care",{conversationId:conversation.id});
    return;
  }
  const crmRouting = forcedProspecting
    ? {allowed:false,stage:"blocked",opportunityId:null as string|null}
    : await getAiCrmRouting(
        connection.organization_id,conversation.id,
      );

  let routingMode: "crm" | "prospecting" =
    "crm";

  let prospectingLeadId:
    string | null = null;

  let prospectingPreviousStatus:
    string | null = null;

  if (forcedProspecting) {
    const prospectingRouting=await getAiProspectingRouting(connection.organization_id,waId);
    if(!prospectingRouting.allowed)return;
    routingMode="prospecting";
    prospectingLeadId=prospectingRouting.leadId;
    prospectingPreviousStatus=prospectingRouting.previousStatus;
  } else if (!crmRouting.allowed) {
    /*
     * Se já existe oportunidade vinculada, o CRM continua sendo
     * a fonte de verdade. Nunca "furamos" um bloqueio do CRM usando
     * a Prospecção como fallback.
     */
    const linkedOpportunityId =
      crmRouting.opportunityId ??
      await getLinkedOpportunityId(
        connection.organization_id,
        conversation.id,
      );

    if (linkedOpportunityId) {
      console.log(
        "AI automation skipped by CRM stage",
        {
          organizationId: connection.organization_id,
          conversationId: conversation.id,
          stage: crmRouting.stage,
          opportunityId: linkedOpportunityId,
        },
      );

      return;
    }

    const prospectingRouting =
      await getAiProspectingRouting(
        connection.organization_id,
        waId,
      );

    if (!prospectingRouting.allowed) {
      console.log(
        "AI automation skipped: no eligible CRM opportunity or prospecting lead",
        {
          organizationId: connection.organization_id,
          conversationId: conversation.id,
          crmStage: crmRouting.stage,
          waId,
        },
      );

      return;
    }

    routingMode = "prospecting";
    prospectingLeadId =
      prospectingRouting.leadId;
    prospectingPreviousStatus =
      prospectingRouting.previousStatus;
  }

  /*
   * Novo Lead/Aguardando Qualificação só deve reiniciar a rodada quando
   * realmente estamos começando uma nova rodada. Antes, qualquer mensagem
   * recebida enquanto a oportunidade continuava em Novo Lead zerava o
   * histórico, fazendo a assistente se apresentar novamente.
   */
  const latestAiConversation =
    await getLatestAiConversationState(
      connection.organization_id,
      conversation.id,
    );

  // Nunca reiniciar uma conversa existente por mensagem recebida.
  // Reinícios devem ocorrer apenas quando uma NOVA rodada for criada explicitamente.
  // Um handoff, pausa ou fechamento sempre prevalece sobre a etapa "Novo Lead".
  if (latestAiConversation && ["handoff","paused","closed"].includes(
    String(latestAiConversation.status ?? "")
  )) {
    console.log("AI skipped: conversation already handed off or paused",{
      conversationId:conversation.id,status:latestAiConversation.status,
    });
    return;
  }
  const shouldResetCrmRound = false;

  const shouldResetProspectingRound =
    routingMode === "prospecting" &&
    prospectingPreviousStatus === "message_sent" &&
    !latestAiConversation;

  if (
    shouldResetCrmRound ||
    shouldResetProspectingRound
  ) {
    const now = new Date().toISOString();

    const { error: resetAiConversationError } = await supabase
      .from("ai_agent_conversations")
      .update({
        status: "active",
        qualification_data: {},
        qualification_score: 0,
        summary: null,
        handoff_reason: null,
        last_ai_message_at: null,
        round_started_at: now,
        updated_at: now,
      })
      .eq(
        "organization_id",
        connection.organization_id,
      )
      .eq(
        "whatsapp_conversation_id",
        conversation.id,
      );

    if (resetAiConversationError) {
      console.error(
        "Failed to reset AI conversation for new routing round",
        {
          organizationId:
            connection.organization_id,
          conversationId:
            conversation.id,
          routingMode,
          opportunityId:
            crmRouting.opportunityId ?? null,
          prospectingLeadId,
          code:
            resetAiConversationError.code,
          message:
            resetAiConversationError.message,
        },
      );

      return;
    }
  } else {
    const skipAutomation =
      await shouldSkipAiAutomation(
        connection.organization_id,
        conversation.id,
      );

    if (skipAutomation) {
      console.log(
        "AI automation skipped for handed-off/paused conversation",
        {
          organizationId:
            connection.organization_id,
          conversationId:
            conversation.id,
          routingMode,
          prospectingLeadId,
        },
      );

      return;
    }
  }

  // Persistir a atribuição sem alterar automaticamente a assistente após
  // a oportunidade mudar de etapa no pipeline.
  const assignedOpportunityId = crmRouting.opportunityId ??
    await getLinkedOpportunityId(connection.organization_id,conversation.id);
  if(assignedOpportunityId){
    const {data:assignmentOpportunity}=await supabase.from("opportunities")
      .select("source").eq("id",assignedOpportunityId)
      .eq("organization_id",connection.organization_id).maybeSingle();
    const normalizedOrigin=String(assignmentOpportunity?.source??"").toLocaleLowerCase("pt-BR");
    const leadOrigin=routingMode==="prospecting"||normalizedOrigin.includes("prospec")
      ? "prospecting"
      : normalizedOrigin.includes("diagn")
        ? "diagnostic"
        : /tr[aá]fego|an[uú]ncio|meta|google|paid/i.test(normalizedOrigin)
          ? "traffic" : "inbound";
    const {error:assignmentError}=await supabase.from("crm_ai_assignments").upsert({
      organization_id: connection.organization_id,
      opportunity_id: assignedOpportunityId,
      whatsapp_conversation_id: conversation.id,
      lead_origin: leadOrigin,
      assistant_type: routingMode==="prospecting" ? "prospecting" : "regina",
      automation_status:"active",
    },{onConflict:"organization_id,opportunity_id",ignoreDuplicates:true});
    if(assignmentError) console.error("crm_ai_assignment_failed",{code:assignmentError.code,conversationId:conversation.id});
  }

  let agentResponse: Response;

  try {
    agentResponse = await fetch(
      `${SUPABASE_URL}/functions/v1/ai-agent-process`,
      {
        method: "POST",
        headers: {
          "Content-Type":
            "application/json; charset=utf-8",
          "x-ai-agent-secret":
            AI_AGENT_INTERNAL_SECRET,
        },
        body: JSON.stringify({
          organization_id:
            connection.organization_id,
          whatsapp_conversation_id:
            conversation.id,
          message: inboundText,
          mode: routingMode,
          prospecting_lead_id:
            prospectingLeadId,
        }),
      },
    );
  } catch (error) {
    console.error(
      "AI agent request failed",
      {
        organizationId: connection.organization_id,
        conversationId: conversation.id,
        error:
          error instanceof Error
            ? error.message
            : "network_error",
      },
    );

    return;
  }

  const agentPayload = await agentResponse
    .json()
    .catch(() => ({})) as AiAgentResponse & {
      code?: string;
      message?: string;
    };

  if (!agentResponse.ok) {
    if (
      agentResponse.status === 404 ||
      (
        agentResponse.status === 409 &&
        agentPayload.code === "agent_disabled"
      )
    ) {
      console.log(
        "AI agent not active for organization",
        {
          organizationId: connection.organization_id,
          conversationId: conversation.id,
          status: agentResponse.status,
          code: agentPayload.code ?? null,
        },
      );

      return;
    }

    console.error(
      "AI agent returned an error",
      {
        organizationId: connection.organization_id,
        conversationId: conversation.id,
        status: agentResponse.status,
        code: agentPayload.code ?? null,
      },
    );

    return;
  }

  const aiMessages = Array.isArray(agentPayload.messages)
    ? agentPayload.messages
        .map((item) => String(item ?? "").trim())
        .filter(Boolean)
        .slice(0, 3)
    : [];

  if (
    aiMessages.length === 0 &&
    typeof agentPayload.reply === "string" &&
    agentPayload.reply.trim()
  ) {
    aiMessages.push(agentPayload.reply.trim());
  }

  if (aiMessages.length === 0) {
    console.warn(
      "AI agent returned no reply messages",
      {
        organizationId: connection.organization_id,
        conversationId: conversation.id,
      },
    );

    return;
  }

  for (let index = 0; index < aiMessages.length; index++) {
    // Revalidar antes de CADA envio: o humano pode assumir enquanto
    // a IA está gerando ou entre mensagens de uma mesma resposta.
    const {data:currentState,error:stateError}=await supabase.from("ai_agent_conversations")
      .select("status").eq("organization_id",connection.organization_id)
      .eq("whatsapp_conversation_id",conversation.id)
      .order("updated_at",{ascending:false}).limit(1).maybeSingle();
    const {data:currentAssignment,error:currentAssignmentError}=await supabase
      .from("crm_ai_assignments").select("assistant_type,automation_status")
      .eq("organization_id",connection.organization_id)
      .eq("whatsapp_conversation_id",conversation.id)
      .order("updated_at",{ascending:false}).limit(1).maybeSingle();
    // O agente grava "handoff" ao gerar uma orientação de urgência e
    // transferir a conversa. Essa mudança feita pela própria resposta
    // NÃO pode cancelar a entrega da orientação antes do primeiro envio.
    // Pausa e tomada de atendimento por humano continuam bloqueando envios.
    const sameRunHandoff =
      agentPayload.handoff === true &&
      currentState?.status === "handoff";
    const {data:currentWaConversation,error:waConversationError}=await supabase
      .from("whatsapp_conversations")
      .select("assigned_user_id")
      .eq("id",conversation.id)
      .eq("organization_id",connection.organization_id)
      .maybeSingle();
    if(stateError||currentAssignmentError||waConversationError||
      !currentWaConversation||
      currentWaConversation.assigned_user_id!==null||
      currentState?.status==="paused"||
      (currentState?.status==="handoff"&&!sameRunHandoff)||
      currentAssignment?.assistant_type==="human"||
      (currentAssignment&&currentAssignment.automation_status!=="active")){
      console.log("AI send canceled: human takeover or pause",{conversationId:conversation.id,index});
      return;
    }
    const currentRouting=await getAiCrmRouting(connection.organization_id,conversation.id);
    // A etapa pode ter avançado para atendimento humano durante a
    // própria resposta de handoff. Respeitar sempre tomada humana.
    if(currentRouting.opportunityId && !currentRouting.allowed && !sameRunHandoff){
      console.log("AI send canceled: CRM stage changed",{conversationId:conversation.id,index});
      return;
    }
    const sent = await sendAiWhatsAppMessage(
      connection,
      conversation.id,
      waId,
      aiMessages[index],
    );

    if (!sent) {
      console.error(
        "Failed to send AI WhatsApp message",
        {
          organizationId: connection.organization_id,
          conversationId: conversation.id,
          messageIndex: index,
        },
      );

      return;
    }

    if (index < aiMessages.length - 1) {
      await new Promise((resolve) =>
        setTimeout(resolve, 700)
      );
    }
  }

  if (agentPayload.handoff === true) {
    await cancelPendingAiFollowups(
      connection.organization_id,
      conversation.id,
      "handoff_requested",
    );

    // Após enviar TODAS as mensagens finais de handoff, entregar o
    // atendimento ao humano no CRM. Fazer isso antes do envio cancelaria
    // a orientação de urgência pelo guard de tomada humana.
    const { data: handoffAssignments, error: handoffAssignmentError } =
      await supabase.from("crm_ai_assignments")
        .update({
          assistant_type: "human",
          automation_status: "paused",
          updated_at: new Date().toISOString(),
        })
        .eq("organization_id", connection.organization_id)
        .eq("whatsapp_conversation_id", conversation.id)
        .eq("assistant_type", "regina")
        .eq("automation_status", "active")
        .select("opportunity_id");
    if (handoffAssignmentError) {
      console.error("AI handoff CRM assignment update failed", {
        conversationId: conversation.id,
        message: handoffAssignmentError.message,
      });
    } else {
      console.log("AI handoff CRM assignment updated", {
        conversationId: conversation.id,
        assignmentsUpdated: handoffAssignments?.length ?? 0,
      });
    }
  } else {
    const followupSourceAiAt =
      new Date().toISOString();

    await scheduleAiFollowups(
      connection,
      conversation.id,
      currentExternalMessageId,
      latestInboundMessage?.message_timestamp ??
        followupSourceAiAt,
      followupSourceAiAt,
    );
  }

  if (
    routingMode === "prospecting" &&
    prospectingLeadId
  ) {
    const { error: prospectingStatusError } =
      await supabase
        .from("prospecting_leads")
        .update({
          status: "in_conversation",
          updated_at:
            new Date().toISOString(),
        })
        .eq("id", prospectingLeadId)
        .eq(
          "organization_id",
          connection.organization_id,
        )
        .in("status", [
          "message_sent",
          "replied",
          "in_conversation",
        ]);

    if (prospectingStatusError) {
      console.error(
        "Failed to mark prospecting lead as in conversation",
        {
          organizationId:
            connection.organization_id,
          prospectingLeadId,
          code:
            prospectingStatusError.code,
          message:
            prospectingStatusError.message,
        },
      );
    }
  }

  if (agentPayload.handoff === true) {
    console.log(
      "AI handoff requested after final AI messages",
      {
        organizationId: connection.organization_id,
        conversationId: conversation.id,
        reason:
          agentPayload.handoff_reason ?? null,
      },
    );
  }
}

async function processMessageStatuses(
  connection: Connection,
  statuses: any[],
) {
  for (const statusItem of statuses) {
    const externalMessageId =
      String(statusItem?.id ?? "").trim();

    const status =
      String(statusItem?.status ?? "").trim();

    if (
      !externalMessageId ||
      !["sent", "delivered", "read", "failed"].includes(status)
    ) {
      continue;
    }

    const occurredAt =
      timestampToIso(statusItem?.timestamp);

    const payload: Record<string, unknown> = {
      delivery_status: status,
    };

    if (status === "delivered") {
      payload.delivered_at = occurredAt;
    }

    if (status === "read") {
      payload.read_at = occurredAt;
      payload.delivered_at = occurredAt;
    }

    if (status === "failed") {
      payload.failed_at = occurredAt;
      // Preserve the actual Meta failure code/details for diagnosis in the Inbox.
      // Status callbacks currently overwrite only delivery_status and lose this data.
      payload.raw_payload = {
        source: "meta_delivery_status",
        external_message_id: externalMessageId,
        status: "failed",
        timestamp: statusItem?.timestamp ?? null,
        errors: Array.isArray(statusItem?.errors) ? statusItem.errors : [],
      };
    }

    const { error } = await supabase
      .from("whatsapp_messages")
      .update(payload)
      .eq(
        "organization_id",
        connection.organization_id,
      )
      .eq(
        "external_message_id",
        externalMessageId,
      );

    if (error) {
      console.error(
        "Failed to update WhatsApp delivery status",
        {
          organizationId:
            connection.organization_id,
          externalMessageId,
          status,
          code: error.code,
        },
      );
    }
  }
}

async function processStandardMessages(
  value: Record<string, any>,
) {
  const phoneNumberId =
    value?.metadata?.phone_number_id;

  if (!phoneNumberId) {
    console.log(
      "Messages webhook without phone_number_id",
    );
    return;
  }

  const connection =
    await findConnection(phoneNumberId);

  if (!connection) {
    return;
  }

  const statuses = value?.statuses ?? [];

  if (Array.isArray(statuses) && statuses.length > 0) {
    await processMessageStatuses(
      connection,
      statuses,
    );
  }

  const messages = value?.messages ?? [];
  const contacts = value?.contacts ?? [];

  const contactMap = new Map<
    string,
    string
  >();

  for (const contact of contacts) {
    const waId =
      normalizePhone(contact?.wa_id);

    if (waId) {
      contactMap.set(
        waId,
        contact?.profile?.name ?? waId,
      );
    }
  }

  for (const message of messages) {
    const waId =
      normalizePhone(message?.from);

    if (!message?.id || !waId) {
      continue;
    }

    const messageTimestamp =
      timestampToIso(message?.timestamp);

    const conversation =
      await findOrCreateConversation(
        connection,
        waId,
        contactMap.get(waId) ?? waId,
        messageTimestamp,
      );

    if (!conversation) {
      continue;
    }

    const isNewInboundMessage =
      await saveMessage(
        connection,
        conversation.id,
        message,
        "inbound",
      );

    if (!isNewInboundMessage) {
      continue;
    }

    await cancelPendingAiFollowups(
      connection.organization_id,
      conversation.id,
      "lead_replied",
    );

    const paidTrafficLeadRegistered =
      await registerPaidTrafficLead(
        connection,
        conversation.id,
        message,
        waId,
        contactMap.get(waId) ?? waId,
      );

    // Create or reuse a CRM lead before Regina processes a diagnostic starter.
    // This is idempotent for redelivered or repeated messages.
    const diagnosticLeadRegistered = await registerDiagnosticLead(
      connection,conversation.id,message,waId,contactMap.get(waId)??waId,
    );

    if (
      !paidTrafficLeadRegistered && !diagnosticLeadRegistered &&
      isUnavailableInboundStarter(message)
    ) {
      await registerUnavailableWhatsappLead(
        connection,
        conversation.id,
        message,
        waId,
        contactMap.get(waId) ?? waId,
      );
    }

    const hybridRouting=await routeHybridProspecting(connection,conversation,message,waId);
    if(hybridRouting==="review"){
      await holdProspectingForReview(connection,conversation,message,"Prospecção: resposta ambígua ou atendimento automático");
      continue;
    }
    if(hybridRouting==="automatic"){
      // Somente uma resposta humana segura promove o lead ao CRM.
      await convertProspectingReplyToCrm(connection,conversation,waId);
      await processAiAgentMessage(connection,conversation,message,waId,true);
      continue;
    }

    // Nas abordagens outbound ou respostas de robôs da clínica, registrar
    // a mensagem e deixar a conversa para a equipe, sem acionar a Regina.
    const inboundBody = textFromMessage(message)?.trim() ?? "";
    if (await shouldHoldEsadsProspectingForHuman(
      connection.organization_id,
      conversation.id,
      inboundBody,
    )) {
      console.log("AI held for human: outbound prospecting or clinic auto-reply", {
        organizationId: connection.organization_id,
        conversationId: conversation.id,
      });
      continue;
    }

    // Primeiro inbound de um lead da Prospecção já o transforma em
    // oportunidade no CRM. Se não for um lead da Prospecção, a RPC
    // simplesmente retorna converted=false e o fluxo segue normalmente.
    await convertProspectingReplyToCrm(
      connection,
      conversation,
      waId,
    );

    await processAiAgentMessage(
      connection,
      conversation,
      message,
      waId,
    );
  }
}

async function processMessageEchoes(
  value: Record<string, any>,
) {
  const phoneNumberId =
    value?.metadata?.phone_number_id;

  if (!phoneNumberId) {
    console.log(
      "smb_message_echoes webhook without phone_number_id",
    );
    return;
  }

  const connection =
    await findConnection(phoneNumberId);

  if (!connection) {
    return;
  }

  const echoes =
    value?.message_echoes ?? [];

  for (const message of echoes) {
    const waId =
      normalizePhone(message?.to);

    if (!message?.id || !waId) {
      continue;
    }

    const messageTimestamp =
      timestampToIso(message?.timestamp);

    const conversation =
      await findOrCreateConversation(
        connection,
        waId,
        null,
        messageTimestamp,
      );

    if (!conversation) {
      continue;
    }

    await saveMessage(
      connection,
      conversation.id,
      message,
      "outbound",
    );
  }
}

async function processHistory(
  value: Record<string, any>,
) {
  const phoneNumberId =
    value?.metadata?.phone_number_id;

  if (!phoneNumberId) {
    console.log(
      "History webhook without phone_number_id",
    );
    return;
  }

  const connection =
    await findConnection(phoneNumberId);

  if (!connection) {
    return;
  }

  const historyChunks =
    value?.history ?? [];

  for (const chunk of historyChunks) {
    if (
      Array.isArray(chunk?.errors) &&
      chunk.errors.length > 0
    ) {
      console.warn(
        "WhatsApp history sync returned errors",
        chunk.errors.map((error: any) => ({
          code: error?.code,
          title: error?.title,
        })),
      );
      continue;
    }

    const threads =
      chunk?.threads ?? [];

    for (const thread of threads) {
      const waId =
        normalizePhone(thread?.id);

      if (!waId) {
        continue;
      }

      const messages =
        thread?.messages ?? [];

      if (messages.length === 0) {
        continue;
      }

      const latestTimestamp =
        messages
          .map((message: any) =>
            timestampToIso(
              message?.timestamp,
            )
          )
          .sort()
          .at(-1) ??
        new Date().toISOString();

      const conversation =
        await findOrCreateConversation(
          connection,
          waId,
          null,
          latestTimestamp,
        );

      if (!conversation) {
        continue;
      }

      for (const message of messages) {
        if (!message?.id) {
          continue;
        }

        const from =
          normalizePhone(message?.from);

        const direction:
          "inbound" | "outbound" =
          from === waId
            ? "inbound"
            : "outbound";

        await saveMessage(
          connection,
          conversation.id,
          message,
          direction,
        );
      }
    }

    console.log(
      "WhatsApp history chunk processed",
      {
        phase:
          chunk?.metadata?.phase ?? null,
        chunkOrder:
          chunk?.metadata?.chunk_order ?? null,
        progress:
          chunk?.metadata?.progress ?? null,
      },
    );
  }
}

async function processAppStateSync(
  value: Record<string, any>,
) {
  const phoneNumberId =
    value?.metadata?.phone_number_id;

  if (!phoneNumberId) {
    console.log(
      "smb_app_state_sync webhook without phone_number_id",
    );
    return;
  }

  const connection =
    await findConnection(phoneNumberId);

  if (!connection) {
    return;
  }

  const updates =
    value?.state_sync ?? [];

  for (const item of updates) {
    if (
      item?.type !== "contact" ||
      item?.action === "remove"
    ) {
      continue;
    }

    const waId =
      normalizePhone(
        item?.contact?.phone_number ??
        item?.contact?.wa_id,
      );

    const fullName =
      String(
        item?.contact?.full_name ??
        item?.contact?.first_name ??
        "",
      ).trim();

    if (!waId || !fullName) {
      continue;
    }

    const {
      error,
    } = await supabase
      .from("whatsapp_conversations")
      .update({
        contact_name: fullName,
        connection_id: connection.id,
        updated_at:
          new Date().toISOString(),
      })
      .eq(
        "organization_id",
        connection.organization_id,
      )
      .eq("wa_id", waId);

    if (error) {
      console.error(
        "Error applying WhatsApp contact sync:",
        {
          waId,
          code: error.code,
        },
      );
    }
  }
}

async function processChange(
  change: MetaChange,
) {
  const field = change?.field;
  const value =
    change?.value ?? {};

  switch (field) {
    case "messages":
      await processStandardMessages(
        value,
      );
      return;

    case "smb_message_echoes":
      await processMessageEchoes(
        value,
      );
      return;

    case "history":
      await processHistory(
        value,
      );
      return;

    case "smb_app_state_sync":
      await processAppStateSync(
        value,
      );
      return;

    default:
      return;
  }
}

async function processPayload(
  payload: any,
) {
  /*
   * Formato padrÃ£o de Webhooks da WABA:
   * object -> entry[] -> changes[].
   */
  const entries =
    payload?.entry ?? [];

  for (const entry of entries) {
    const changes =
      entry?.changes ?? [];

    for (const change of changes) {
      await processChange(change);
    }
  }

  /*
   * Alguns fluxos/parceiros de coexistÃªncia podem encaminhar
   * history/state_sync no formato direto:
   * { id, event, data }.
   * Mantemos compatibilidade sem alterar o fluxo padrÃ£o.
   */
  if (
    payload?.event &&
    payload?.data &&
    (
      payload.event === "history" ||
      payload.event === "smb_app_state_sync"
    )
  ) {
    await processChange({
      field: payload.event,
      value: payload.data,
    });
  }
}

Deno.serve(async (request) => {
  const url = new URL(request.url);

  // =====================================================
  // META WEBHOOK VERIFICATION
  // =====================================================

  if (request.method === "GET") {
    const mode =
      url.searchParams.get("hub.mode");

    const token =
      url.searchParams.get(
        "hub.verify_token",
      );

    const challenge =
      url.searchParams.get(
        "hub.challenge",
      );

    if (
      mode === "subscribe" &&
      token === VERIFY_TOKEN &&
      challenge
    ) {
      return new Response(
        challenge,
        {
          status: 200,
          headers: {
            "Content-Type":
              "text/plain",
          },
        },
      );
    }

    return jsonResponse(
      {
        error:
          "Webhook verification failed",
      },
      403,
    );
  }

  // =====================================================
  // WHATSAPP EVENTS
  // =====================================================

  if (request.method === "POST") {
    try {
      const rawBody =
        await request.text();

      const signature =
        request.headers.get(
          "x-hub-signature-256",
        );

      const signatureIsValid =
        await verifyMetaSignature(
          rawBody,
          signature,
        );

      if (!signatureIsValid) {
        console.error(
          "Invalid WhatsApp webhook signature",
        );

        return jsonResponse(
          {
            error:
              "Invalid signature",
          },
          401,
        );
      }

      const payload =
        JSON.parse(rawBody);

      console.log(
        "WhatsApp webhook received",
        {
          object:
            payload?.object ?? null,
          event:
            payload?.event ?? null,
          fields:
            (
              payload?.entry ?? []
            ).flatMap(
              (entry: any) =>
                (
                  entry?.changes ?? []
                ).map(
                  (change: any) =>
                    change?.field,
                ),
            ),
        },
      );

      await processPayload(payload);

      return jsonResponse({
        received: true,
      });
    } catch (error) {
      console.error(
        "WhatsApp webhook processing error:",
        error,
      );

      return jsonResponse(
        {
          error:
            "Webhook processing failed",
        },
        500,
      );
    }
  }

  return jsonResponse(
    {
      error: "Method not allowed",
    },
    405,
  );
});
