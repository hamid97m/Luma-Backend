// Persian (fa) strings for everything the backend shows to end users:
// Telegram bot messages, notifications, Stars invoices and pre-checkout errors.
// To add another language later, copy this file and switch the export in i18n/index.ts.

export const fa = {
  bot: {
    openAppButton: 'باز کردن لوما ❤️',
    // New-message notification button — deep-links straight into the chat.
    replyButton: 'پاسخ دادن',
    seeRequestButton: 'دیدن درخواست',
    openChatButton: 'باز کردن چت',
    start:
      'بیا داخل اپ → مچ‌ها منتظرتن 💫 هر وقت بخواهی می‌توانی حسابت را متوقف یا حذف کنی.',
    description: [
      'به لوما خوش اومدی 💜',
      '',
      'لوما جاییه که آدم‌های واقعی رو همین داخل تلگرام پیدا می‌کنی — بدون نصب اپ جدا، بدون شماره تلفن.',
      '',
      'پروفایلت رو بساز، سوایپ کن، مچ شو و گفتگو رو شروع کن. هر وقت هم بخوای، می‌تونی حسابت رو متوقف یا حذف کنی.',
      '',
      'آماده‌ای؟ دکمهٔ پایین رو بزن و شروع کن ✨',
    ].join('\n'),
  },
  support: {
    prompt: 'مشکلت چیه؟ در یک پیام برایم بفرست تا برایت تیکت پشتیبانی باز کنم.',
    ticketSaved: 'ممنون — تیکتت ثبت شد. همین‌جا و داخل اپ جواب می‌دهیم.',
    tooManyOpen:
      'چند تیکت باز داری — لطفاً قبل از باز کردن تیکت جدید، منتظر پاسخ بمان.',
    saveFailed: 'ببخشید، ذخیره نشد. لطفاً دوباره /support را امتحان کن.',
    ticketReply: (preview: string, answer: string) =>
      `📮 پاسخ پشتیبانی\n\nمشکل تو:\n«${preview}»\n\nپاسخ ما:\n${answer}`,
  },
  notify: {
    match: (name: string) => `${name} لایکت کرد! لوما را باز کن ❤️`,
    matchWithQuestion: (name: string, question: string) =>
      `${name} لایکت کرد و ازت پرسیده:\n«${question}»\nلوما را باز کن و جوابش را بده ❤️`,
    newLike: (name: string) => `${name} لایکت کرد 💛 — برای دیدن، لوما را باز کن`,
    // Reminder to a paused member (profile hidden until a new photo is uploaded).
    pauseReminder: 'پروفایلت هنوز پنهانه 🙈 یک عکس واضح از چهرهٔ خودت بذار تا دوباره دیده بشی؛ چند ثانیه بیشتر طول نمی‌کشه.',
    // Reminders to a woman who has been away for a few days.
    winbackUnread: (n: number) => `${n} پیام نخونده داری 💬 منتظر جوابتن، بیا یه سر بزن`,
    winbackMatches: (n: number) => `${n} نفر باهات مچ شدن و منتظرن سر صحبت باز بشه 💛`,
    // A woman's daily picks from the people who liked her (2 or 3 names).
    likesDigest: (names: string[]) => `${names.join('، ')} لایکت کردن 💛 بیا ببین کدومشون رو می‌پسندی`,
    newMessage: (name: string, body: string) => `پیام جدید از ${name}\n${body}`,
    giftIntro: (name: string, emoji: string) =>
      `${name} برایت هدیه فرستاده ${emoji} — لوما را باز کن و ببین کی!`,
    messageRequest: (name: string) => `📩 ${name} برایت درخواست پیام فرستاده`,
    requestAccepted: (name: string) => `${name} درخواست پیامت را قبول کرد 🎉 حالا می‌توانید چت کنید`,
    paused: 'عکس پروفایلت را بررسی کردیم و به نظر می‌رسد غیرواقعی است یا مشکلی دارد، برای همین پروفایلت موقتاً از نمایش خارج شد. لطفاً یک عکس واقعی و استاندارد از خودت در لوما بارگذاری کن تا پروفایلت دوباره نمایش داده شود ✨',
    photoRemoved: 'یکی از عکس‌های پروفایلت با قوانین لوما جور نبود و حذف شد. عکس برهنه یا جنسی، شماره تماس، آیدی و تبلیغ مجاز نیست 🙏',
    fakePhotoWarningWoman:
      'عکس پروفایلت غیرواقعی گزارش شده. خودت زیبایی و لازم نیست عکس شخص دیگری را بگذاری. کسانی که می‌شناسی اینجا تو را نمی‌بینند. یک عکس واقعی از خودت بگذار.',
    fakePhotoWarningMan:
      'عکس پروفایلت جعلی گزارش شده. آن را با یک عکس واقعی از خودت عوض کن، وگرنه حسابت را مسدود می‌کنیم.',
    faceVerifyRequired: 'برای امنیت لوما لازم است چهره‌ات را تأیید کنی 🙏 لوما را باز کن و سه سلفی کوتاه بگیر (روبه‌رو، چپ و راست). عکس‌ها فقط برای اطمینان از واقعی بودن تو بررسی می‌شوند، محرمانه می‌مانند و بعد از بررسی پاک می‌شوند 🔒',
    faceVerifyRejected: 'تأیید چهره‌ات پذیرفته نشد 🙏 لطفاً دوباره لوما را باز کن و سه سلفی واضح در نور خوب بگیر، طوری که صورتت کامل داخل کادر باشد.',
    facePhotoMismatch: 'عکس پروفایلت با چهره‌ای که در تأیید چهره ثبت کردی یکی نیست، برای همین عکس حذف شد و پروفایلت موقتاً نمایش داده نمی‌شود. لطفاً لوما را باز کن و عکس خودت را بگذار تا پروفایلت دوباره نمایش داده شود ✨',
    fallbackName: 'یک نفر',
  },
  push: {
    // Push notification titles. message/match/like titles are the other person's name.
    title: {
      app: 'لوما',
      gift: 'هدیه جدید 🎁',
      referralQualified: 'دعوتت پذیرفته شد',
      referralReward: 'جایزه گرفتی 🎉',
      premiumPurchased: 'پریمیوم فعال شد ⭐',
      likesDigest: 'لایک‌های امروزت 💛',
      pauseReminder: 'پروفایلت هنوز پنهانه',
      winbackUnread: 'پیام نخونده داری 💬',
      winbackMatches: 'مچ‌هات منتظرن 💛',
      accountPaused: 'پروفایلت پنهان شد',
      faceVerifyRequired: 'تأیید چهره لازم است',
      faceVerifyRejected: 'تأیید چهره پذیرفته نشد',
      facePhotoMismatch: 'این عکس خودت نیست',
      photoWarning: 'عکست را بررسی کن',
      photoRemoved: 'یک عکست حذف شد',
      supportReply: 'پشتیبانی پاسخ داد',
      reportThanks: 'ممنون از گزارشت 🙏',
      accountBanned: 'حسابت مسدود شد',
      accountSuspended: 'حسابت موقتاً تعلیق شد',
    },
  },
  referral: {
    qualified: (name: string) => `${name} با لینک دعوت تو عضو لوما شد 🎉 مرسی که لوما رو معرفی می‌کنی!`,
    rewardSwipes: (n: number) => `جایزه دعوت از دوستان: ${n} دیسکاوری اضافه گرفتی! 🔥`,
    rewardPremium: (days: number) => `جایزه دعوت از دوستان: ${days} روز اشتراک پریمیوم گرفتی! 🌟`,
    likesUnlocked: (days: number) => `دوستت عضو لوما شد 🎉 تا ${days} روز دیگه می‌تونی همه‌ی کسایی که لایکت کردن رو ببینی 💛`,
  },
  gifts: {
    invoiceTitle: (emoji: string) => `هدیه ${emoji}`,
    invoiceDescription: 'ارسال هدیه',
    sentYouGift: (emoji: string) => `برایت هدیه فرستاد ${emoji}`,
    checkoutUnavailable: 'این هدیه دیگر موجود نیست.',
    checkoutAlreadyProcessed: 'این هدیه قبلاً پردازش شده است.',
    checkoutPriceMismatch: 'قیمت همخوانی ندارد.',
    checkoutSoldOut: 'این هدیه همین الان تمام شد.',
  },
  premium: {
    invoiceDescriptionFallback: (days: number) => `اشتراک پرمیوم ${days} روزه`,
    checkoutUnavailable: 'این خرید دیگر در دسترس نیست.',
    checkoutAlreadyProcessed: 'این خرید قبلاً پردازش شده است.',
    checkoutPriceMismatch: 'قیمت همخوانی ندارد.',
    purchased: (days: number) =>
      `تبریک! 🌟 اشتراک پریمیوم ${days} روزه‌ات فعال شد.\nحالا می‌تونی ببینی کی لایکت کرده و بدون محدودیت گفتگو کنی. لوما رو باز کن ✨`,
  },
  // AI report review (moderation/reportAiReview.ts). Never name the reported user.
  moderation: {
    reportThanksBanned: 'ممنون که گزارش دادی 🙏 بررسی کردیم و حق با تو بود؛ حساب این کاربر برای همیشه مسدود شد.',
    reportThanksSuspended: (days: number) =>
      `ممنون که گزارش دادی 🙏 بررسی کردیم و حق با تو بود؛ حساب این کاربر به مدت ${days} روز تعلیق شد.`,
    accountBanned:
      'حساب لومای تو به خاطر نقض قوانین (رفتار توهین‌آمیز یا آزاردهنده با کاربران دیگر) مسدود شد. اگر فکر می‌کنی اشتباهی رخ داده، به پشتیبانی پیام بده.',
    accountSuspended: (until: string) =>
      `به خاطر گزارش کاربران و نقض قوانین لوما، حسابت تا ${until} موقتاً تعلیق شد. لطفاً با بقیه محترمانه رفتار کن 🙏`,
  },
  chat: {
    seedGreeting: 'سلام',
  },
  icebreaker: {
    // Index-aligned with ICEBREAKER_PROMPTS (src/icebreakers/catalog.ts).
    questions: [
      'جمعه ایده‌آل تو چه شکلی است؟',
      'می‌توانی حدس بزنی کدامش دروغ است؟',
      'راه به‌دست‌آوردن دل تو چیست؟',
      'تو دیوانه‌وار عاشق چه چیزی هستی؟',
      'قرار اول بی‌نقص از نظر تو چیست؟',
      'موافقی یا مخالف؟',
      'به نظرت با هم می‌سازیم؟',
      'تو چطور — صبح آرام یا برنامه فشرده؟',
      'عجیب‌ترین مهارت تو چیست؟',
      'با من می‌آیی؟',
      'آخرین بار چه چیزی تو را خنداند؟',
      'تو دنبال چه نشانه‌های مثبتی هستی؟',
    ],
    fallbackQuestion: 'تو چطور؟',
  },
  // "Ask a friend" bot DMs (asks/notify.ts).
  ask: {
    memberRequest: (name: string) => `${name} نظرت رو می‌خواد 👀`,
    memberRequestButton: 'ببین و جواب بده',
    answered: (name: string) => `${name} نظرش رو گفت`,
    answeredButton: 'ببین',
    remind: (name: string) => `${name} هنوز منتظر نظرته`,
    remindButton: 'جواب بده',
    nudge: 'خودت هم لوما رو امتحان کن؟ برای خانم‌ها رایگانه 💛',
    nudgeButton: 'ساخت پروفایل',
    friendFallbackName: 'دوستت',
  },
};
