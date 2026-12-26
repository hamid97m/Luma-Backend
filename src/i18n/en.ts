import type { Messages } from './index.js'

// English strings for everything the backend shows to end users.
// Mirrors fa.ts key-for-key; the shape test enforces it.
export const en = {
  bot: {
    openAppButton: 'Open Luma ❤️',
    replyButton: 'Reply',
    seeRequestButton: 'See request',
    openChatButton: 'Open chat',
    start:
      'Come on in → your matches are waiting 💫 You can pause or delete your account any time.',
    description: [
      'Welcome to Luma 💜',
      '',
      'Luma is where you meet real people right inside Telegram — no separate app, no phone number.',
      '',
      'Build your profile, swipe, match and start talking. You can pause or delete your account whenever you like.',
      '',
      'Ready? Tap the button below to get started ✨',
    ].join('\n'),
  },
  support: {
    prompt: "What's the problem? Send it to me in one message and I'll open a support ticket for you.",
    ticketSaved: 'Thanks — your ticket is saved. We reply here and inside the app.',
    tooManyOpen:
      'You have several open tickets — please wait for a reply before opening a new one.',
    saveFailed: "Sorry, that didn't save. Please try /support again.",
    ticketReply: (preview: string, answer: string) =>
      `📮 Support reply\n\nYour issue:\n“${preview}”\n\nOur answer:\n${answer}`,
  },
  notify: {
    match: (name: string) => `${name} liked you back! Open Luma ❤️`,
    matchWithQuestion: (name: string, question: string) =>
      `${name} liked you back and asks:\n“${question}”\nOpen Luma and answer ❤️`,
    newLike: (name: string) => `${name} liked you 💛 — open Luma to see`,
    pauseReminder: 'Your profile is still hidden 🙈 Add one clear photo of your own face to be seen again. It only takes a few seconds.',
    winbackUnread: (n: number) => `You have ${n} unread ${n === 1 ? 'message' : 'messages'} 💬 Come and reply`,
    winbackMatches: (n: number) => `${n} ${n === 1 ? 'match is' : 'matches are'} waiting for you to say hello 💛`,
    likesDigest: (names: string[]) => `${names.join(', ')} liked you 💛 Come and see who you like back`,
    newMessage: (name: string, body: string) => `New message from ${name}\n${body}`,
    giftIntro: (name: string, emoji: string) =>
      `${name} sent you a gift ${emoji} — open Luma to see who!`,
    messageRequest: (name: string) => `📩 ${name} sent you a message request`,
    requestAccepted: (name: string) => `${name} accepted your message request 🎉 You can chat now`,
    paused: 'We reviewed your profile photo and it looks fake or has a problem, so your profile is temporarily hidden. Please upload a real, standard photo of yourself in Luma to be visible again ✨',
    photoRemoved: 'One of your profile photos did not follow Luma\'s rules and was removed. Nude or sexual photos, phone numbers, IDs and ads are not allowed 🙏',
    fakePhotoWarningWoman:
      'Your profile photo was reported as fake. You are beautiful, and there is no need for someone else\'s photo. People you know will not see you here. Upload a real photo of yourself.',
    fakePhotoWarningMan:
      'Your profile photo was reported as fake. Replace it with a real photo of yourself, or we will block your account.',
    faceVerifyRequired: 'To keep Luma safe, please verify your face 🙏 Open Luma and take three quick selfies (front, left and right). They are only used to confirm you are real, they stay confidential and are deleted after the check 🔒',
    faceVerifyRejected: 'Your face verification was not accepted 🙏 Please open Luma again and take three clear selfies in good light, with your whole face inside the frame.',
    facePhotoMismatch: 'Your profile photo does not match the face from your face check, so it was removed and your profile is temporarily hidden. Please open Luma and upload a photo of yourself to be visible again ✨',
    fallbackName: 'Someone',
  },
  push: {
    // Push notification titles. message/match/like titles are the other person's name.
    title: {
      app: 'Luma',
      gift: 'New gift 🎁',
      referralQualified: 'Invite accepted',
      referralReward: 'Reward unlocked 🎉',
      premiumPurchased: 'Premium is active ⭐',
      likesDigest: 'Today\'s likes 💛',
      pauseReminder: 'Your profile is still hidden',
      winbackUnread: 'You have unread messages 💬',
      winbackMatches: 'Your matches are waiting 💛',
      accountPaused: 'Profile hidden',
      faceVerifyRequired: 'Face verification needed',
      faceVerifyRejected: 'Face verification not accepted',
      facePhotoMismatch: 'That photo is not you',
      photoWarning: 'Check your photo',
      photoRemoved: 'A photo was removed',
      supportReply: 'Support replied',
      reportThanks: 'Thanks for your report 🙏',
      accountBanned: 'Your account was banned',
      accountSuspended: 'Your account is suspended',
    },
  },
  referral: {
    qualified: (name: string) => `${name} joined Luma with your invite link 🎉 Thanks for spreading the word!`,
    rewardSwipes: (n: number) => `Referral reward: you got ${n} extra discovery swipes! 🔥`,
    rewardPremium: (days: number) => `Referral reward: you got ${days} days of Premium! 🌟`,
    likesUnlocked: (days: number) => `Your friend joined Luma 🎉 You can see everyone who liked you for ${days} more days 💛`,
  },
  gifts: {
    invoiceTitle: (emoji: string) => `Gift ${emoji}`,
    invoiceDescription: 'Send a gift',
    sentYouGift: (emoji: string) => `sent you a gift ${emoji}`,
    checkoutUnavailable: 'This gift is no longer available.',
    checkoutAlreadyProcessed: 'This gift has already been processed.',
    checkoutPriceMismatch: "The price doesn't match.",
    checkoutSoldOut: 'This gift just sold out.',
  },
  premium: {
    invoiceDescriptionFallback: (days: number) => `${days}-day Premium subscription`,
    checkoutUnavailable: 'This purchase is no longer available.',
    checkoutAlreadyProcessed: 'This purchase has already been processed.',
    checkoutPriceMismatch: "The price doesn't match.",
    purchased: (days: number) =>
      `Congrats! 🌟 Your ${days}-day Premium is active.\nNow you can see who liked you and chat without limits. Open Luma ✨`,
  },
  moderation: {
    reportThanksBanned: "Thanks for reporting 🙏 We checked and you were right; this user's account has been permanently banned.",
    reportThanksSuspended: (days: number) =>
      `Thanks for reporting 🙏 We checked and you were right; this user's account has been suspended for ${days} days.`,
    accountBanned:
      "Your Luma account has been banned for breaking the rules (insulting or harassing other users). If you think this is a mistake, contact support.",
    accountSuspended: (until: string) =>
      `Because of user reports and breaking Luma's rules, your account is suspended until ${until}. Please be respectful to others 🙏`,
  },
  chat: {
    seedGreeting: 'Hi',
  },
  icebreaker: {
    questions: [
      'What does your ideal Friday look like?',
      'Can you guess which one is the lie?',
      "And what's the way to your heart?",
      'What are you crazy about?',
      "What's your perfect first date?",
      'Agree or disagree?',
      'So — will we get along?',
      'And you — slow morning or packed schedule?',
      "What's your weirdest skill?",
      'Would you come along?',
      'What made you laugh lately?',
      'What green flags do you look for?',
    ],
    fallbackQuestion: 'What about you?',
  },
  ask: {
    memberRequest: (name: string) => `${name} wants your opinion 👀`,
    memberRequestButton: 'See and answer',
    answered: (name: string) => `${name} gave her opinion`,
    answeredButton: 'See',
    remind: (name: string) => `${name} is still waiting for your opinion`,
    remindButton: 'Answer',
    nudge: "Want to try Luma yourself? It's free for women 💛",
    nudgeButton: 'Create a profile',
    friendFallbackName: 'Your friend',
  },
} satisfies Messages
