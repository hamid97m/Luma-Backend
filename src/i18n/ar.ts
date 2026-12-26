import type { Messages } from './index.js'

// Arabic (Modern Standard, informal register) strings for everything the
// backend shows to end users. Mirrors fa.ts key-for-key.
export const ar = {
  bot: {
    openAppButton: 'افتح لوما ❤️',
    replyButton: 'رد',
    seeRequestButton: 'عرض الطلب',
    openChatButton: 'فتح المحادثة',
    start:
      'تفضّل بالدخول → مطابقاتك في انتظارك 💫 يمكنك إيقاف حسابك مؤقتًا أو حذفه في أي وقت.',
    description: [
      'أهلًا بك في لوما 💜',
      '',
      'لوما هو المكان الذي تلتقي فيه بأشخاص حقيقيين داخل تيليجرام مباشرة — بدون تطبيق منفصل وبدون رقم هاتف.',
      '',
      'أنشئ ملفك، اسحب، طابق وابدأ المحادثة. ويمكنك إيقاف حسابك مؤقتًا أو حذفه متى شئت.',
      '',
      'جاهز؟ اضغط الزر بالأسفل وابدأ ✨',
    ].join('\n'),
  },
  support: {
    prompt: 'ما المشكلة؟ أرسلها لي في رسالة واحدة وسأفتح لك تذكرة دعم.',
    ticketSaved: 'شكرًا — تم حفظ تذكرتك. سنرد هنا وداخل التطبيق.',
    tooManyOpen:
      'لديك عدة تذاكر مفتوحة — يرجى انتظار الرد قبل فتح تذكرة جديدة.',
    saveFailed: 'عذرًا، لم يتم الحفظ. يرجى تجربة /support مرة أخرى.',
    ticketReply: (preview: string, answer: string) =>
      `📮 رد الدعم\n\nمشكلتك:\n«${preview}»\n\nردّنا:\n${answer}`,
  },
  notify: {
    match: (name: string) => `${name} أعجب بك أيضًا! افتح لوما ❤️`,
    matchWithQuestion: (name: string, question: string) =>
      `${name} أعجب بك أيضًا ويسألك:\n«${question}»\nافتح لوما وأجب ❤️`,
    newLike: (name: string) => `${name} أعجب بك 💛 — افتح لوما لترى`,
    pauseReminder: 'ملفك ما زال مخفيًا 🙈 أضف صورة واضحة لوجهك ليظهر من جديد، لن يستغرق ذلك سوى ثوانٍ.',
    winbackUnread: (n: number) => `لديك ${n} رسالة غير مقروءة 💬 بانتظار ردّك`,
    winbackMatches: (n: number) => `${n} توافق بانتظار أن تبدئي الحديث 💛`,
    likesDigest: (names: string[]) => `${names.join('، ')} أعجبوا بك 💛 تعالي وشاهدي من يعجبك منهم`,
    newMessage: (name: string, body: string) => `رسالة جديدة من ${name}\n${body}`,
    giftIntro: (name: string, emoji: string) =>
      `${name} أرسل لك هدية ${emoji} — افتح لوما لترى من!`,
    messageRequest: (name: string) => `📩 ${name} أرسل لك طلب مراسلة`,
    requestAccepted: (name: string) => `تم قبول طلب مراسلتك من ${name} 🎉 يمكنكما الدردشة الآن`,
    paused: 'راجعنا صورة ملفك ويبدو أنها غير حقيقية أو بها مشكلة، لذلك تم إخفاء ملفك مؤقتًا. من فضلك ارفع صورة حقيقية وواضحة لنفسك في لوما ليظهر ملفك من جديد ✨',
    photoRemoved: 'إحدى صور ملفك لم تلتزم بقواعد لوما وتم حذفها. الصور العارية أو الجنسية وأرقام الهواتف والمعرّفات والإعلانات غير مسموحة 🙏',
    fakePhotoWarningWoman:
      'أُبلغ عن صورة ملفك على أنها ليست لكِ. أنتِ جميلة، ولا حاجة لصورة شخص آخر. من تعرفينهم لن يروكِ هنا. ضعي صورة حقيقية لكِ.',
    fakePhotoWarningMan:
      'أُبلغ عن صورة ملفك على أنها مزيفة. استبدلها بصورة حقيقية لك، وإلا سنحظر حسابك.',
    faceVerifyRequired: 'للحفاظ على أمان لوما، يرجى تأكيد وجهك 🙏 افتح لوما والتقط ثلاث صور سيلفي سريعة (من الأمام، يسارًا ويمينًا). تُستخدم فقط للتأكد من أنك شخص حقيقي، وتبقى سرية وتُحذف بعد المراجعة 🔒',
    faceVerifyRejected: 'لم يتم قبول تأكيد وجهك 🙏 من فضلك افتح لوما مرة أخرى والتقط ثلاث صور سيلفي واضحة في إضاءة جيدة، بحيث يكون وجهك كاملًا داخل الإطار.',
    facePhotoMismatch: 'صورة ملفك لا تطابق الوجه الذي سجّلته في تأكيد الوجه، لذلك حُذفت الصورة وتم إخفاء ملفك مؤقتًا. من فضلك افتح لوما وارفع صورة لك أنت ليظهر ملفك من جديد ✨',
    fallbackName: 'شخص ما',
  },
  push: {
    // Push notification titles. message/match/like titles are the other person's name.
    title: {
      app: 'لوما',
      gift: 'هدية جديدة 🎁',
      referralQualified: 'تم قبول دعوتك',
      referralReward: 'حصلت على مكافأة 🎉',
      premiumPurchased: 'تم تفعيل بريميوم ⭐',
      likesDigest: 'إعجابات اليوم 💛',
      pauseReminder: 'ملفك ما زال مخفيًا',
      winbackUnread: 'لديك رسائل غير مقروءة 💬',
      winbackMatches: 'توافقاتك بانتظارك 💛',
      accountPaused: 'ملفك مخفي',
      faceVerifyRequired: 'مطلوب تأكيد الوجه',
      faceVerifyRejected: 'لم يتم قبول تأكيد الوجه',
      facePhotoMismatch: 'هذه الصورة ليست لك',
      photoWarning: 'تحقق من صورتك',
      photoRemoved: 'تم حذف صورة',
      supportReply: 'رد فريق الدعم',
      reportThanks: 'شكراً على بلاغك 🙏',
      accountBanned: 'تم حظر حسابك',
      accountSuspended: 'تم تعليق حسابك مؤقتاً',
    },
  },
  referral: {
    qualified: (name: string) => `${name} انضم إلى لوما عبر رابط دعوتك 🎉 شكرًا لأنك تعرّف الناس على لوما!`,
    rewardSwipes: (n: number) => `مكافأة الدعوة: حصلت على ${n} سحبة اكتشاف إضافية! 🔥`,
    rewardPremium: (days: number) => `مكافأة الدعوة: حصلت على ${days} يومًا من بريميوم! 🌟`,
    likesUnlocked: (days: number) => `انضمت صديقتك إلى لوما 🎉 يمكنك رؤية كل من أُعجب بك لمدة ${days} يومًا إضافيًا 💛`,
  },
  gifts: {
    invoiceTitle: (emoji: string) => `هدية ${emoji}`,
    invoiceDescription: 'إرسال هدية',
    sentYouGift: (emoji: string) => `أرسل لك هدية ${emoji}`,
    checkoutUnavailable: 'هذه الهدية لم تعد متاحة.',
    checkoutAlreadyProcessed: 'تمت معالجة هذه الهدية مسبقًا.',
    checkoutPriceMismatch: 'السعر غير متطابق.',
    checkoutSoldOut: 'نفدت هذه الهدية للتو.',
  },
  premium: {
    invoiceDescriptionFallback: (days: number) => `اشتراك بريميوم لمدة ${days} يومًا`,
    checkoutUnavailable: 'هذا الشراء لم يعد متاحًا.',
    checkoutAlreadyProcessed: 'تمت معالجة هذا الشراء مسبقًا.',
    checkoutPriceMismatch: 'السعر غير متطابق.',
    purchased: (days: number) =>
      `مبروك! 🌟 تم تفعيل اشتراك بريميوم لمدة ${days} يومًا.\nالآن يمكنك رؤية من أعجب بك والدردشة بلا حدود. افتح لوما ✨`,
  },
  moderation: {
    reportThanksBanned: 'شكراً على بلاغك 🙏 راجعنا الأمر وكنت على حق؛ تم حظر حساب هذا المستخدم نهائياً.',
    reportThanksSuspended: (days: number) =>
      `شكراً على بلاغك 🙏 راجعنا الأمر وكنت على حق؛ تم تعليق حساب هذا المستخدم لمدة ${days} أيام.`,
    accountBanned:
      'تم حظر حسابك في لوما بسبب مخالفة القواعد (إهانة المستخدمين الآخرين أو مضايقتهم). إذا كنت تعتقد أن هذا خطأ، تواصل مع الدعم.',
    accountSuspended: (until: string) =>
      `بسبب بلاغات المستخدمين ومخالفة قواعد لوما، تم تعليق حسابك مؤقتاً حتى ${until}. يرجى احترام الآخرين 🙏`,
  },
  chat: {
    seedGreeting: 'مرحبًا',
  },
  icebreaker: {
    questions: [
      'كيف يبدو يوم الجمعة المثالي بالنسبة لك؟',
      'هل تستطيع تخمين أيّها الكذبة؟',
      'وما الطريق إلى قلبك أنت؟',
      'ما الشيء الذي تعشقه بجنون؟',
      'ما هو الموعد الأول المثالي في رأيك؟',
      'هل توافق أم تعارض؟',
      'هل تظن أننا سننسجم؟',
      'وأنت — صباح هادئ أم جدول مزدحم؟',
      'ما هي مهارتك الغريبة؟',
      'هل ستأتي معي؟',
      'ما آخر شيء أضحكك؟',
      'ما العلامات الإيجابية التي تبحث عنها؟',
    ],
    fallbackQuestion: 'وأنت؟',
  },
  ask: {
    memberRequest: (name: string) => `${name} تريد رأيك 👀`,
    memberRequestButton: 'شاهدي وأجيبي',
    answered: (name: string) => `${name} قالت رأيها`,
    answeredButton: 'شاهدي',
    remind: (name: string) => `${name} ما زالت تنتظر رأيك`,
    remindButton: 'أجيبي',
    nudge: 'هل تريدين تجربة لوما بنفسك؟ مجاني للنساء 💛',
    nudgeButton: 'إنشاء ملف شخصي',
    friendFallbackName: 'صديقتك',
  },
} satisfies Messages
