import { Bot, Context, InlineKeyboard, webhookCallback } from 'grammy'
import { createHash } from 'crypto'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { sql } from './db.js'
import { WEBHOOK_ROUTE_PREFIX } from './webhookRoute.js'
import { isStandby, standbyBotGuard } from './appMode.js'
import { createTicket, shouldCaptureSupport } from './support/service.js'
import { validatePreCheckout, handleGiftPaid } from './gifts/service.js'
import {
  PREMIUM_PAYLOAD_PREFIX, validatePremiumPreCheckout, handlePremiumPaid,
} from './premium/service.js'
import { tFor, mapTelegramLang, LOCALES, type Locale } from './i18n/index.js'
import type { MessageButton } from './messaging/messageButton.js'
import { parseRefCode, stashReferralClaim } from './referrals/attribution.js'
import { parseJoinTag, recordJoinTagStart } from './joinTags/attribution.js'
import { botStatusTracker, recordBotStatus } from './botStatus.js'

let _bot: Bot | null = null

function getBot(): Bot {
  if (!_bot) {
    _bot = new Bot(process.env.BOT_TOKEN!)
    if (isStandby()) _bot.api.config.use(standbyBotGuard)
    _bot.api.config.use(botStatusTracker)
  }
  return _bot
}

// Learned from Telegram at startup; API responses (e.g. the banned 401) use it
// so the frontend can deep-link into the bot chat without hardcoding the handle.
let botUsername: string | null = null

export function getBotUsername(): string | null {
  return botUsername
}

// The webhook lives under WEBHOOK_ROUTE_PREFIX (see webhookRoute.ts); the
// segment after it is an unguessable, BOT_TOKEN-derived token. server.ts exempts
// that prefix from the initData auth hook (Telegram sends no Authorization header).
//
// Two independent derivations from BOT_TOKEN so the value that appears in the
// URL (and thus in access logs) is never the same as the secret-token header
// that actually authenticates the request. No extra env var to configure.
function derive(salt: string): string {
  return createHash('sha256').update(`${process.env.BOT_TOKEN ?? ''}:${salt}`).digest('hex')
}

export function webhookPath(): string {
  return `${WEBHOOK_ROUTE_PREFIX}/${derive('path').slice(0, 32)}`
}

function webhookSecretToken(): string {
  return derive('secret')
}

/** Locale for a bot reply: the user's saved choice when they have one, else
 * the Telegram client language (brand-new users have no row yet or a NULL locale). */
async function replyLocale(ctx: Context): Promise<Locale> {
  const tgId = ctx.from?.id
  if (tgId) {
    // A failed lookup falls back to the Telegram language (never fatal).
    const [data] = await sql<{ locale: string | null }[]>`
      select locale from users where telegram_id = ${tgId}`.catch(() => [])
    if (data?.locale) return data.locale as Locale
  }
  return mapTelegramLang(ctx.from?.language_code)
}

async function sendStart(ctx: Context): Promise<void> {
  const t = tFor(await replyLocale(ctx))
  const keyboard = new InlineKeyboard().webApp(t.bot.openAppButton, process.env.WEB_URL!)
  await ctx.reply(t.bot.start, { reply_markup: keyboard })
}

async function clearPending(ctx: Context): Promise<void> {
  const tgId = ctx.from?.id
  if (tgId) {
    await sql`update users set awaiting_support_since = null where telegram_id = ${tgId}`
      .catch((err) => console.error('[bot] clear support prompt failed:', err?.message ?? err))
  }
}

async function promptSupport(ctx: Context): Promise<void> {
  const tgId = ctx.from?.id
  if (tgId) {
    await sql`update users set awaiting_support_since = ${new Date().toISOString()} where telegram_id = ${tgId}`
      .catch((err) => console.error('[bot] set support prompt failed:', err?.message ?? err))
  }
  const t = tFor(await replyLocale(ctx))
  await ctx.reply(t.support.prompt)
}

let handlersRegistered = false

function registerHandlers(bot: Bot): void {
  if (handlersRegistered) return
  handlersRegistered = true

  // --- Bot reachability (users.bot_status) ---
  // Telegram reports block/stop ('kicked') and unblock/Start ('member') of the private chat.
  bot.on('my_chat_member', async (ctx, next) => {
    const upd = ctx.myChatMember
    if (upd.chat.type === 'private') {
      const s = upd.new_chat_member.status
      if (s === 'kicked') await recordBotStatus(upd.from.id, 'blocked')
      else if (s === 'member') await recordBotStatus(upd.from.id, 'active')
    }
    return next()
  })
  // Anyone writing to the bot can be reached.
  bot.on('message', async (ctx, next) => {
    if (ctx.chat.type === 'private' && ctx.from) await recordBotStatus(ctx.from.id, 'active')
    return next()
  })

  // --- Telegram Stars payments (gifts + premium; must precede the message catch-alls) ---
  // The invoice payload routes: `premium:<txId>` -> premium, anything else -> gifts.
  bot.on('pre_checkout_query', async (ctx) => {
    const q = ctx.preCheckoutQuery
    const result = q.invoice_payload.startsWith(PREMIUM_PAYLOAD_PREFIX)
      ? await validatePremiumPreCheckout(q.invoice_payload.slice(PREMIUM_PAYLOAD_PREFIX.length), q.total_amount, q.currency)
      : await validatePreCheckout(q.invoice_payload, q.total_amount, q.currency)
    await ctx.answerPreCheckoutQuery(result.ok, result.ok ? undefined : { error_message: result.reason })
  })

  bot.on('message:successful_payment', async (ctx) => {
    const sp = ctx.message.successful_payment
    const run = sp.invoice_payload.startsWith(PREMIUM_PAYLOAD_PREFIX)
      ? handlePremiumPaid(sp.invoice_payload.slice(PREMIUM_PAYLOAD_PREFIX.length), sp.telegram_payment_charge_id, ctx.from.id, sp.total_amount)
      : handleGiftPaid(sp.invoice_payload, sp.telegram_payment_charge_id, ctx.from.id, sp.total_amount)
    await run.catch((err) => console.error('[bot] payment handler failed:', err?.message ?? err))
  })

  bot.command('start', async (ctx) => {
    // Deep link from the app's Blocked screen: t.me/<bot>?start=support
    if (ctx.match === 'support') return promptSupport(ctx)
    const refCode = parseRefCode(typeof ctx.match === 'string' ? ctx.match : null)
    if (refCode && ctx.from) await stashReferralClaim(ctx.from.id, refCode)
    const joinTag = parseJoinTag(typeof ctx.match === 'string' ? ctx.match : null)
    if (joinTag && ctx.from) await recordJoinTagStart(ctx.from.id, joinTag)
    await clearPending(ctx)
    await sendStart(ctx)
  })

  bot.command('support', promptSupport)

  // Capture the next plain message as a ticket when a /support prompt is pending.
  bot.on('message', async (ctx, next) => {
    const tgId = ctx.from?.id
    const text = ctx.message?.text
    if (!tgId) return next()

    // Lookup failure = "no pending prompt" → fall through to the /start reply.
    const [user] = await sql<{ id: string; awaiting_support_since: string | null; locale: string | null }[]>`
      select id, awaiting_support_since, locale from users where telegram_id = ${tgId}`
      .catch((err) => {
        console.error('[bot] support capture lookup failed:', err?.message ?? err)
        return []
      })

    if (!user || !shouldCaptureSupport(text, user.awaiting_support_since ?? null, Date.now())) {
      return next()
    }

    const t = tFor((user.locale as Locale | null) ?? mapTelegramLang(ctx.from?.language_code))
    await sql`update users set awaiting_support_since = null where id = ${user.id}`
      .catch((err) => console.error('[bot] clear support prompt failed:', err?.message ?? err))
    const result = await createTicket(user.id, text!)
    const keyboard = new InlineKeyboard().webApp(t.bot.openAppButton, process.env.WEB_URL!)
    if (result.ok) {
      await ctx.reply(t.support.ticketSaved, { reply_markup: keyboard })
    } else if (result.error === 'too_many_open_tickets') {
      await ctx.reply(t.support.tooManyOpen)
    } else {
      await ctx.reply(t.support.saveFailed)
    }
  })

  // Any other command or message we don't explicitly support falls through
  // to here and is treated the same as /start.
  bot.on('message', sendStart)
}

/**
 * Register the Telegram webhook route on the Fastify app. Must run before
 * `app.listen()` (Fastify won't accept new routes afterwards). This only wires
 * up the in-process handler — no network calls; `initWebhook` tells Telegram
 * where to POST. The route is exempt from the global rate limit because bursts
 * of queued updates (e.g. after a restart) arrive from Telegram's IP range.
 */
export function mountWebhook(app: FastifyInstance): void {
  const bot = getBot()
  registerHandlers(bot)
  const handler = webhookCallback(bot, 'fastify', { secretToken: webhookSecretToken() })
  // grammy rethrows handler errors under webhooks (bot.catch only covers
  // polling). Unhandled, Fastify answers 500 and Telegram redelivers the same
  // update forever (e.g. a reply to a user who blocked the bot → 403). Log it
  // and acknowledge with 200 so one bad update can't loop.
  app.post(
    webhookPath(),
    { config: { rateLimit: false }, logLevel: 'silent' },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        await (handler as (req: FastifyRequest, rep: FastifyReply) => Promise<unknown>)(request, reply)
      } catch (err) {
        const update = request.body as { update_id?: number; message?: { chat?: { id?: number } } } | undefined
        const kind = update ? Object.keys(update).filter((k) => k !== 'update_id').join(',') : 'unknown'
        const cause = (err as { error?: unknown })?.error ?? err
        console.error(
          `[bot] webhook update ${update?.update_id ?? '?'} (${kind}, chat ${update?.message?.chat?.id ?? '-'}) failed:`,
          (cause as Error)?.message ?? cause,
        )
        if (!reply.sent) return reply.code(200).send('')
      }
      return reply
    },
  )
}

/**
 * Initialise the bot and register the webhook with Telegram. Call AFTER
 * `app.listen()` so the endpoint is already accepting requests. `setWebhook`
 * also atomically disables any previous long-polling loop on Telegram's side,
 * so switching from polling to webhooks needs no manual `deleteWebhook`.
 */
export async function initWebhook(publicBaseUrl: string): Promise<void> {
  const bot = getBot()
  await bot.init()
  botUsername = bot.botInfo.username
  const url = `${publicBaseUrl.replace(/\/+$/, '')}${webhookPath()}`
  await bot.api.setWebhook(url, {
    secret_token: webhookSecretToken(),
    allowed_updates: ['message', 'pre_checkout_query', 'my_chat_member'],
    drop_pending_updates: false,
  })
  // "What can this bot do?" text follows the Telegram client language. The
  // call without language_code is the default for clients in any other language.
  // Cosmetic: a failure here must never take the webhook (and the process) down.
  try {
    await bot.api.setMyDescription(tFor('fa').bot.description)
    for (const locale of LOCALES) {
      await bot.api.setMyDescription(tFor(locale).bot.description, { language_code: locale })
    }
  } catch (err) {
    console.warn('[bot] setMyDescription failed (non-fatal):', err)
  }
  console.log(`[bot] webhook set (@${botUsername})`)
}

/**
 * Standby counterpart of `initWebhook`: learn the bot username (used in API
 * responses) without registering a webhook, so the live deployment keeps the bot.
 */
export async function initStandbyBot(): Promise<void> {
  const bot = getBot()
  await bot.init()
  botUsername = bot.botInfo.username
  console.log(`[bot] standby: webhook NOT registered (@${botUsername})`)
}

/** Mini-app URL that opens straight into a match's chat (screen=matches + chat=<id>). */
export function chatUrl(matchId: string): string {
  return `${process.env.WEB_URL!}?screen=matches&chat=${encodeURIComponent(matchId)}`
}

/** Deep link to the Requests inbox on the Matches screen. */
export function requestsUrl(): string {
  return `${process.env.WEB_URL!}?screen=matches&tab=requests`
}

export interface MatchNotifyRecipient {
  telegramId: number
  matchName: string
  matchPhoto: string | null
  locale: Locale | null
  /** The match's icebreaker question, already in the recipient's locale. */
  question?: string | null
  /** Deep-links the button to the new chat when set. */
  matchId?: string
}

export async function notifyMatch(recipients: MatchNotifyRecipient[]): Promise<void> {
  const bot = getBot()

  const send = ({ telegramId, matchName, matchPhoto, locale, question, matchId }: MatchNotifyRecipient) => {
    const t = tFor(locale)
    const keyboard = matchId
      ? new InlineKeyboard().webApp(t.bot.replyButton, chatUrl(matchId))
      : new InlineKeyboard().webApp(t.bot.openAppButton, process.env.WEB_URL!)
    const caption = question ? t.notify.matchWithQuestion(matchName, question) : t.notify.match(matchName)

    return matchPhoto
      ? bot.api.sendPhoto(telegramId, matchPhoto, { caption, reply_markup: keyboard })
      : bot.api.sendMessage(telegramId, caption, { reply_markup: keyboard })
  }

  const results = await Promise.allSettled(recipients.map(send))
  for (const [i, r] of results.entries()) {
    if (r.status === 'rejected') {
      console.error(`[bot] match notify to ${recipients[i].telegramId} failed:`, r.reason?.message ?? r.reason)
    }
  }
}

/** DM a recipient that a new person liked them. Always names the liker (FOMO
 * teaser) even when they will be locked behind the paywall in-app. */
export async function notifyNewLike(
  toTelegramId: number,
  likerName: string,
  locale: Locale | null,
): Promise<void> {
  const t = tFor(locale)
  const bot = getBot()
  const keyboard = new InlineKeyboard().webApp(t.bot.openAppButton, process.env.WEB_URL!)
  // Like DMs are text-only by design — no liker photo (the reveal happens in-app).
  await bot.api.sendMessage(toTelegramId, t.notify.newLike(likerName), { reply_markup: keyboard })
}

/** Plain reminder DM with a button into the app (`screen` deep-links it). Throws on Telegram errors. */
export async function notifyReminder(toTelegramId: number, text: string, locale: Locale | null, screen?: string): Promise<void> {
  const t = tFor(locale)
  const url = screen ? `${process.env.WEB_URL!}?screen=${screen}` : process.env.WEB_URL!
  await getBot().api.sendMessage(toTelegramId, text, { reply_markup: new InlineKeyboard().webApp(t.bot.openAppButton, url) })
}

/** A woman's daily picks: several people who liked her, in one DM. Throws on Telegram errors. */
export async function notifyLikesDigest(toTelegramId: number, names: string[], locale: Locale | null): Promise<void> {
  const t = tFor(locale)
  const keyboard = new InlineKeyboard().webApp(t.bot.openAppButton, `${process.env.WEB_URL!}?screen=likes`)
  await getBot().api.sendMessage(toTelegramId, t.notify.likesDigest(names), { reply_markup: keyboard })
}

/** DM a referrer that someone they invited has qualified (completed a profile). */
export async function notifyReferralQualified(toTelegramId: number, referredName: string, locale: Locale | null): Promise<void> {
  try {
    const t = tFor(locale)
    const bot = getBot()
    const keyboard = new InlineKeyboard().webApp(t.bot.openAppButton, process.env.WEB_URL!)
    await bot.api.sendMessage(toTelegramId, t.referral.qualified(referredName), { reply_markup: keyboard })
  } catch (err) {
    console.error('notifyReferralQualified failed', err)
  }
}

/** DM a woman that a friend she invited unlocked her whole likes list. Opens Likes. */
export async function notifyLikesUnlocked(toTelegramId: number, days: number, locale: Locale | null): Promise<void> {
  try {
    const t = tFor(locale)
    const keyboard = new InlineKeyboard().webApp(t.bot.openAppButton, `${process.env.WEB_URL!}?screen=likes`)
    await getBot().api.sendMessage(toTelegramId, t.referral.likesUnlocked(days), { reply_markup: keyboard })
  } catch (err) {
    console.error('notifyLikesUnlocked failed', err)
  }
}

/** Text of the referral-reward DM (also the push body). */
export function referralRewardText(
  milestone: { rewardType: string; rewardAmount: number },
  locale: Locale | null,
): string {
  const t = tFor(locale)
  return milestone.rewardType === 'premium_days'
    ? t.referral.rewardPremium(milestone.rewardAmount)
    : t.referral.rewardSwipes(milestone.rewardAmount)
}

/** DM a referrer that they earned a referral milestone reward. */
export async function notifyReferralReward(
  toTelegramId: number,
  milestone: { rewardType: string; rewardAmount: number },
  locale: Locale | null,
): Promise<void> {
  try {
    const t = tFor(locale)
    const bot = getBot()
    const text = referralRewardText(milestone, locale)
    const keyboard = new InlineKeyboard().webApp(t.bot.openAppButton, process.env.WEB_URL!)
    await bot.api.sendMessage(toTelegramId, text, { reply_markup: keyboard })
  } catch (err) {
    console.error('notifyReferralReward failed', err)
  }
}

/** DM a buyer that their premium purchase is active. */
export async function notifyPremiumPurchased(toTelegramId: number, durationDays: number, locale: Locale | null): Promise<void> {
  const t = tFor(locale)
  const bot = getBot()
  const keyboard = new InlineKeyboard().webApp(t.bot.openAppButton, process.env.WEB_URL!)
  await bot.api.sendMessage(toTelegramId, t.premium.purchased(durationDays), { reply_markup: keyboard })
}

// Channel that receives an ops notification on every confirmed Stars purchase.
// Defaults to the internal payments channel; overridable via env so the target
// can be changed without a code edit. Set to an empty string to disable.
const DEFAULT_PAYMENT_NOTIFY_CHAT_ID = '-1004417654720'

function paymentNotifyChatId(): string | null {
  const id = process.env.PAYMENT_NOTIFY_CHAT_ID ?? DEFAULT_PAYMENT_NOTIFY_CHAT_ID
  const trimmed = id.trim()
  return trimmed.length > 0 ? trimmed : null
}

/** Post a payment-success notice to the ops channel. No-ops when the channel is
 * unconfigured (e.g. tests/local). Never throws — a notification failure must
 * not affect the payment flow; it only logs. */
export async function notifyPaymentChannel(text: string): Promise<void> {
  const chatId = paymentNotifyChatId()
  if (!chatId) return
  try {
    await getBot().api.sendMessage(chatId, text)
  } catch (err) {
    console.error('[bot] payment channel notify failed:', (err as Error)?.message ?? err)
  }
}

/** DM a user that their profile was paused for photo review and a new photo is
 * required to return to discovery. */
export async function notifyPaused(toTelegramId: number, locale: Locale | null): Promise<void> {
  const t = tFor(locale)
  const bot = getBot()
  const keyboard = new InlineKeyboard().webApp(t.bot.openAppButton, process.env.WEB_URL!)
  await bot.api.sendMessage(toTelegramId, t.notify.paused, { reply_markup: keyboard })
}

/** DM: an admin asked the user to verify their face (three selfies in the app). */
export async function notifyFaceVerifyRequired(toTelegramId: number, locale: Locale | null): Promise<void> {
  const t = tFor(locale)
  const keyboard = new InlineKeyboard().webApp(t.bot.openAppButton, process.env.WEB_URL!)
  await getBot().api.sendMessage(toTelegramId, t.notify.faceVerifyRequired, { reply_markup: keyboard })
}

/** DM: the profile photos don't match the user's selfie — upload your own photo. */
export async function notifyFacePhotoMismatch(toTelegramId: number, locale: Locale | null): Promise<void> {
  const t = tFor(locale)
  const keyboard = new InlineKeyboard().webApp(t.bot.openAppButton, process.env.WEB_URL!)
  await getBot().api.sendMessage(toTelegramId, t.notify.facePhotoMismatch, { reply_markup: keyboard })
}

/** DM: an admin rejected the user's face verification; they can try again. */
export async function notifyFaceVerifyRejected(toTelegramId: number, locale: Locale | null): Promise<void> {
  const t = tFor(locale)
  const keyboard = new InlineKeyboard().webApp(t.bot.openAppButton, process.env.WEB_URL!)
  await getBot().api.sendMessage(toTelegramId, t.notify.faceVerifyRejected, { reply_markup: keyboard })
}

/** Text of the fake-photo warning (also the push body). */
export function fakePhotoWarningText(locale: Locale | null, gender: string | null): string {
  const t = tFor(locale)
  return gender === 'man' ? t.notify.fakePhotoWarningMan : t.notify.fakePhotoWarningWoman
}

/** Halfway warning when fake-photo reports hit half the pause threshold.
 * Women (and anyone who isn't a man) get a reassuring note; men get a block threat. */
export async function notifyFakePhotoWarning(
  toTelegramId: number,
  locale: Locale | null,
  gender: string | null,
): Promise<void> {
  const t = tFor(locale)
  const text = fakePhotoWarningText(locale, gender)
  const bot = getBot()
  const keyboard = new InlineKeyboard().webApp(t.bot.openAppButton, process.env.WEB_URL!)
  await bot.api.sendMessage(toTelegramId, text, { reply_markup: keyboard })
}

/** A non-main photo failed the AI photo check and was removed; opens the profile. */
export async function notifyPhotoRemoved(toTelegramId: number, locale: Locale | null): Promise<void> {
  const t = tFor(locale)
  const bot = getBot()
  const keyboard = new InlineKeyboard().webApp(t.bot.openAppButton, `${process.env.WEB_URL!}?screen=profile`)
  await bot.api.sendMessage(toTelegramId, t.notify.photoRemoved, { reply_markup: keyboard })
}

/** Build the optional inline keyboard for an admin message. Returns undefined
 * when no button is configured — the message then goes out with no keyboard.
 * Exported for unit testing of the url/screen/none branches. */
export function buildMessageKeyboard(button?: MessageButton): InlineKeyboard | undefined {
  if (!button) return undefined
  if (button.kind === 'url') return new InlineKeyboard().url(button.title, button.url)
  // screen → open the mini app at a specific tab via a query param.
  const url = `${process.env.WEB_URL!}?screen=${encodeURIComponent(button.screen)}`
  return new InlineKeyboard().webApp(button.title, url)
}

/** Raw admin DM (broadcast or single user). Optionally attaches one inline
 * button (url link or mini-app screen deep link); no button → no keyboard.
 * Throws on Telegram errors so the caller can react to 403/429. */
export async function sendBroadcastMessage(
  toTelegramId: number,
  text: string,
  button?: MessageButton,
): Promise<void> {
  const bot = getBot()
  const keyboard = buildMessageKeyboard(button)
  await bot.api.sendMessage(toTelegramId, text, keyboard ? { reply_markup: keyboard } : {})
}

// Telegram chat ids may be given as a numeric string ('-100…') or a '@username'.
// forwardMessage wants a number for the former, so coerce numeric-looking ids.
function toChatId(id: string | number): string | number {
  if (typeof id === 'number') return id
  return /^-?\d+$/.test(id) ? Number(id) : id
}

/** Forward a channel message to one recipient (broadcast delivery). Shows the
 * native "Forwarded from …" header. Throws on Telegram errors so the broadcast
 * loop can react to 403/429 exactly like the text path. */
export async function forwardBroadcastMessage(
  toTelegramId: number,
  fromChatId: string | number,
  messageId: number,
): Promise<void> {
  const bot = getBot()
  await bot.api.forwardMessage(toTelegramId, toChatId(fromChatId), messageId)
}

// Chat used to pre-flight a forward broadcast: dedicated override, else the ops
// payments channel (the bot is already an admin there). Empty disables it.
function forwardPreviewChatId(): string | null {
  const id = process.env.BROADCAST_PREVIEW_CHAT_ID ?? process.env.PAYMENT_NOTIFY_CHAT_ID ?? DEFAULT_PAYMENT_NOTIFY_CHAT_ID
  const trimmed = id.trim()
  return trimmed.length > 0 ? trimmed : null
}

/** Prove the bot can forward the given source message BEFORE spamming every
 * recipient: forward it once to the preview chat, then delete that copy. Throws
 * the Telegram error if the message is unreachable (bot not in the channel,
 * wrong id, deleted). Returns false (skips) when no preview chat is configured. */
export async function verifyForwardSource(fromChatId: string | number, messageId: number): Promise<boolean> {
  const previewChat = forwardPreviewChatId()
  if (!previewChat) return false
  const bot = getBot()
  const sent = await bot.api.forwardMessage(toChatId(previewChat), toChatId(fromChatId), messageId)
  try { await bot.api.deleteMessage(toChatId(previewChat), sent.message_id) } catch { /* best-effort cleanup */ }
  return true
}

export async function notifyNewMessage(
  toTelegramId: number,
  senderName: string,
  messageBody: string,
  senderPhoto: string | null,
  matchId: string | undefined,
  locale: Locale | null,
): Promise<void> {
  const t = tFor(locale)
  const bot = getBot()
  // Deep-link the button straight to this chat (screen=matches + chat=<id>), so
  // tapping the notification opens the conversation, not the app's home tab.
  // Falls back to the app root when no matchId is supplied.
  const url = matchId ? chatUrl(matchId) : process.env.WEB_URL!
  // "Reply" when we can open the chat directly; the generic "open app" label
  // only when there's no matchId to deep-link to.
  const buttonLabel = matchId ? t.bot.replyButton : t.bot.openAppButton
  const keyboard = new InlineKeyboard().webApp(buttonLabel, url)
  const caption = t.notify.newMessage(senderName, messageBody)

  if (senderPhoto) {
    // Telegram caps photo captions at 1024 chars; a long message body would
    // otherwise make sendPhoto fail. Truncate — this is just a notification nudge.
    const photoCaption = caption.length > 1024 ? `${caption.slice(0, 1023)}…` : caption
    try {
      await bot.api.sendPhoto(toTelegramId, senderPhoto, { caption: photoCaption, reply_markup: keyboard })
      return
    } catch (err) {
      // 403 = the user blocked the bot; a text DM would fail the same way, so
      // surface it. Anything else (Telegram couldn't fetch the photo URL, bad
      // file, …) must not cost the user the notification: fall back to text.
      if ((err as { error_code?: number })?.error_code === 403) throw err
      console.warn('[bot] sendPhoto failed, sending text notification instead:', (err as Error)?.message ?? err)
    }
  }
  await bot.api.sendMessage(toTelegramId, caption, { reply_markup: keyboard })
}

/** DM a recipient that someone sent them a gift as an intro. */
export async function notifyGiftIntro(toTelegramId: number, senderName: string, emoji: string, locale: Locale | null): Promise<void> {
  const t = tFor(locale)
  const bot = getBot()
  const keyboard = new InlineKeyboard().webApp(t.bot.openAppButton, process.env.WEB_URL!)
  await bot.api.sendMessage(toTelegramId, t.notify.giftIntro(senderName, emoji), { reply_markup: keyboard })
}

/** DM a woman that a message request is waiting (text only: no photo, no body). */
export async function notifyMessageRequest(toTelegramId: number, senderName: string, locale: Locale | null): Promise<void> {
  const t = tFor(locale)
  const bot = getBot()
  const keyboard = new InlineKeyboard().webApp(t.bot.seeRequestButton, requestsUrl())
  await bot.api.sendMessage(toTelegramId, t.notify.messageRequest(senderName), { reply_markup: keyboard })
}

/** DM the sender that their message request was accepted; opens the chat. */
export async function notifyRequestAccepted(
  toTelegramId: number,
  accepterName: string,
  matchId: string,
  locale: Locale | null,
): Promise<void> {
  const t = tFor(locale)
  const bot = getBot()
  const keyboard = new InlineKeyboard().webApp(t.bot.openChatButton, chatUrl(matchId))
  await bot.api.sendMessage(toTelegramId, t.notify.requestAccepted(accepterName), { reply_markup: keyboard })
}

/** Text of the support-reply DM (also the push body): preview capped at 200
 * chars, whole text at 4000 (Telegram's limit is 4096). */
export function ticketReplyText(issuePreview: string, answer: string, locale: Locale | null): string {
  const t = tFor(locale)
  const preview = issuePreview.length > 200 ? `${issuePreview.slice(0, 199)}…` : issuePreview
  const text = t.support.ticketReply(preview, answer)
  return text.length > 4000 ? `${text.slice(0, 3999)}…` : text
}

export async function notifyTicketReply(
  toTelegramId: number,
  issuePreview: string,
  answer: string,
  locale: Locale | null,
): Promise<void> {
  const t = tFor(locale)
  const bot = getBot()
  const keyboard = new InlineKeyboard().webApp(t.bot.openAppButton, process.env.WEB_URL!)
  await bot.api.sendMessage(toTelegramId, ticketReplyText(issuePreview, answer, locale), { reply_markup: keyboard })
}

/** Telegram's catalog of gifts the bot can send. Return type is inferred from
 * grammy's own API types (Gift[]), avoiding a bare `@grammyjs/types` import that
 * isn't a declared backend dependency and fails to resolve in the deploy build. */
export async function getGiftCatalog() {
  const { gifts } = await getBot().api.getAvailableGifts()
  return gifts
}

/** Send a gift to a user, funded by the bot's Star float. `note` is clamped to 128 chars. */
export async function sendGiftToUser(telegramId: number, giftId: string, note?: string): Promise<void> {
  const text = note?.trim().slice(0, 128)
  await getBot().api.sendGift(telegramId, giftId, text ? { text } : undefined)
}

/** Create a Telegram Stars (XTR) invoice link. `payload` is the gift_transactions.id. */
export async function createGiftInvoiceLink(
  payload: string, title: string, description: string, stars: number,
): Promise<string> {
  return getBot().api.createInvoiceLink(
    title, description, payload, '', 'XTR', [{ label: title, amount: stars }],
  )
}

/** Refund a Stars payment (used when sendGift fails after the buyer paid). */
export async function refundGift(telegramId: number, chargeId: string): Promise<void> {
  await getBot().api.refundStarPayment(telegramId, chargeId)
}

/** Current bot Star balance (integer Stars). */
export async function getBotStarBalance(): Promise<number> {
  const { amount } = await getBot().api.getMyStarBalance()
  return amount
}

/** Stars invoice link for a premium purchase. Payload is `premium:<premium_transactions.id>`
 * so the shared bot payment handlers can dispatch between gifts and premium. */
export async function createPremiumInvoiceLink(
  transactionId: string, title: string, description: string, stars: number,
): Promise<string> {
  return getBot().api.createInvoiceLink(
    title, description, `premium:${transactionId}`, '', 'XTR', [{ label: title, amount: stars }],
  )
}

/** Refund a premium Stars payment (used when granting time fails after payment). */
export async function refundPremiumPayment(telegramId: number, chargeId: string): Promise<void> {
  await getBot().api.refundStarPayment(telegramId, chargeId)
}

/**
 * Fetch the user's current Telegram profile photo (server-side) as raw bytes.
 * Returns null when the user has no profile photo, or on any Telegram/network
 * failure — callers treat that as "no photo available" rather than an error.
 *
 * Telegram stores profile photos at ~640px max, so the largest available size
 * (the last / widest `PhotoSize` in the group) is the best resolution we can
 * get — there is no higher-res original to request.
 */
export async function fetchTelegramProfilePhoto(
  telegramId: number
): Promise<{ buffer: Buffer; mime: string } | null> {
  const bot = getBot()
  try {
    const photos = await bot.api.getUserProfilePhotos(telegramId, { limit: 1 })
    if (photos.total_count === 0 || photos.photos.length === 0) return null

    // photos.photos[0] is a PhotoSize[] sorted small→large; pick the largest.
    const group = photos.photos[0]
    const largest = group.reduce((a, b) => (b.width > a.width ? b : a))

    const file = await bot.api.getFile(largest.file_id)
    if (!file.file_path) return null

    const url = `https://api.telegram.org/file/bot${process.env.BOT_TOKEN}/${file.file_path}`
    const res = await fetch(url)
    if (!res.ok) return null

    const buffer = Buffer.from(await res.arrayBuffer())
    // Derive the mime from the file extension, NOT the download response header:
    // Telegram's file server returns application/octet-stream for photo downloads,
    // which our storage bucket's allowed_mime_types (jpeg/png/webp/heic) rejects.
    // Profile photos are effectively always jpeg.
    const p = file.file_path.toLowerCase()
    const mime = p.endsWith('.png')
      ? 'image/png'
      : p.endsWith('.webp')
        ? 'image/webp'
        : 'image/jpeg'
    return { buffer, mime }
  } catch (err) {
    console.error(`[bot] fetchTelegramProfilePhoto(${telegramId}) failed:`, (err as any)?.message ?? err)
    return null
  }
}

/** One text DM with a single Mini App (web_app) button. Throws on Telegram
 *  errors (403 = the user blocked or never started the bot). */
export async function sendWebAppMessage(
  toTelegramId: number,
  text: string,
  buttonLabel: string,
  url: string,
): Promise<void> {
  const bot = getBot()
  await bot.api.sendMessage(toTelegramId, text, { reply_markup: new InlineKeyboard().webApp(buttonLabel, url) })
}
