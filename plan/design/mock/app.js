/*
 * Cutwright app mock behaviour (P10.00). Demo only: hash routing,
 * theme and language toggles, frame stepping, note and approval
 * feedback, and the final approve dialog. The real app (P10.01)
 * replaces every simulated action here with an API call; the string
 * catalogues below are the contract it implements, and
 * check-mock.mjs fails if a key exists in one language only.
 *
 * Persian strings follow the formal voice and ZWNJ rules of the
 * spec (section 3): شما forms, نمی‌تواند style compounds, Persian
 * punctuation, and no em dash or en dash anywhere.
 */
/* global document, window */
"use strict";

const STRINGS = {
  en: {
    "nav-inbox": "Inbox",
    "nav-projects": "Projects",
    "nav-queue": "Queue",
    "nav-creators": "Creators",
    "nav-formats": "Formats",
    "nav-dashboard": "Dashboard",
    "nav-proposals": "Proposals",
    "nav-issues": "Issues",
    "nav-sign-in": "Sign in page",
    "command-label": "Command box",
    "command-placeholder": "Ask for a change on this page, in English or Persian",
    "conn-live": "Live",
    "theme-dark": "Dark",
    "theme-light": "Light",
    "sign-in-title": "Sign in",
    "sign-in-subtitle": "One account for every project on this instance.",
    "email-label": "Email",
    "password-label": "Password",
    "sign-in-error": "Sign in failed. Check the email and password, then try again.",
    "sign-in-btn": "Sign in",
    "sign-in-hint": "The first account on an instance is owner everywhere.",
    "inbox-title": "Inbox",
    "inbox-subtitle": "Stations waiting for you, by priority, deadline, then waiting time.",
    "new-edit": "New edit",
    "priority-urgent": "Urgent",
    "priority-high": "High",
    "priority-normal": "Normal",
    "priority-low": "Low",
    "waiting": "waiting",
    "ready": "ready",
    "open": "Open",
    "projects-title": "Projects",
    "projects-subtitle": "Every edit belongs to one project, with an owner, members and a priority.",
    "new-project": "New project",
    "project-subtitle": "Members, roles, edits and the daily slot limit. Only the owner edits these.",
    "members-title": "Members",
    "role-owner": "owner",
    "role-approver": "approver",
    "role-operator": "operator",
    "role-viewer": "viewer",
    "edits-title": "Edits",
    "edit-subtitle": "Reel format · Project North · deadline",
    "upload-more": "Add media",
    "line-progress-title": "Line progress",
    "edit-note": "Stations 1 to 4 approved. Captions is waiting for approval.",
    "queue-position-title": "Queue position",
    "queue-position-label": "Graphics and sound draft",
    "jobs-ahead": "jobs ahead",
    "eta-label": "ETA",
    "open-queue": "Open queue",
    "upload-title": "New edit and upload",
    "upload-subtitle": "Resumable upload from phone or desktop. The server checks disk space before intake starts.",
    "dropzone": "Drop footage here, or choose files",
    "choose-files": "Choose files",
    "upload-resume": "resume state: paused at 62 percent, will continue",
    "upload-progress": "Upload progress",
    "resume": "Resume",
    "upload-speed": "uploading at 18 MB per second",
    "pause": "Pause",
    "title-label": "Edit title",
    "format-label": "Format",
    "format-hint": "The format decides the station line for this edit.",
    "create-edit": "Create edit",
    "script-title": "Script",
    "state-awaiting": "awaiting approval",
    "round-label": "round",
    "script-lines-title": "Lines",
    "read-sheet-title": "Read sheet",
    "read-sheet-hint": "One line per screen. Space or swipe advances. Works offline once loaded.",
    "transcript-title": "Transcript against script",
    "transcript-hint": "Mismatched words are marked. Fix them here or ask for changes.",
    "notes-title": "Notes",
    "no-notes": "No notes yet.",
    "approve": "Approve",
    "request-changes": "Request changes",
    "next-station": "Next station",
    "takes-title": "Takes",
    "takes-subtitle": "The agent pick is marked with its reason. Click another take to change it directly.",
    "topic-other": "other",
    "rough-title": "Rough cut",
    "presence": "Demo approver is reviewing",
    "release-hold": "Release hold",
    "play": "Play",
    "step-back": "Back 1 frame",
    "step-forward": "Forward 1 frame",
    "selected-range": "Selected range",
    "cuts-title": "Cuts",
    "cut-tighten": "Segment 2 drags. Tighten it.",
    "nudge-back": "Nudge back 1 frame",
    "nudge-forward": "Nudge forward 1 frame",
    "progress-title": "Draft progress",
    "layer-base": "Base",
    "layer-matte": "Matte ranges",
    "topic-cut": "cut",
    "note-add-label": "New note on the selected range",
    "note-add-btn": "Add note",
    "findings-title": "Findings and judge",
    "finding-range": "changed range needs review",
    "redo-reason-label": "Redo reason",
    "redo": "Redo with reason",
    "look-title": "Look",
    "look-subtitle": "Stills at every cut, before and after the grade.",
    "stills-title": "Stills at cuts",
    "look-hint": "Too dark at frame 300. Face too low in the wide shots.",
    "grade-title": "Grade",
    "look-preset-label": "Preset look",
    "look-preset-hint": "Only the preset looks are offered.",
    "topic-look": "look",
    "captions-title": "Captions",
    "state-changed": "changed ranges highlighted",
    "caption-list-title": "Caption list",
    "edit-caption": "Edit",
    "split-merge": "Split or merge",
    "caption-hint": "Fixing one word re-renders only that range.",
    "caption-style-label": "Caption style",
    "caption-style-hint": "Only this preset's styles are offered.",
    "finding-caption": "highlight needs review",
    "topic-captions": "captions",
    "graphics-title": "Graphics and sound",
    "graphics-subtitle": "Every layer on the proxy. Toggle layers, mute or solo a lane, drop a cue.",
    "cue-list-title": "Cues",
    "toggle-layer": "Toggle layer",
    "drop-cue": "Drop cue",
    "music-loud": "music too loud under line 2",
    "mute": "Mute",
    "solo": "Solo",
    "layer-composite": "Composite",
    "running-elapsed": "running, elapsed",
    "topic-graphics": "graphics",
    "final-title": "Final",
    "final-subtitle": "Full resolution player, QA and judge results, cover. Approving final is the one confirmation.",
    "qa-title": "Checks",
    "qa-pass": "pass",
    "qa-export": "export QA",
    "qa-cue": "cue QA",
    "judge-problem": "judge: card covers the face",
    "final-note-hint": "A note at final names the station it reopens.",
    "approve-final": "Approve final",
    "queue-title": "Queue",
    "queue-subtitle": "Every running and waiting job, by pool, with position and ETA. Owners can cancel or pause a project.",
    "pressure-chip": "host pressure",
    "pressure-text": "Host pressure is above threshold, so heavy and background claims are paused. Running jobs continue.",
    "pool-heavy": "matte, depth, final renders",
    "position-label": "position",
    "cancel-job": "Cancel",
    "layer-encode": "Encode",
    "pool-render": "proxy drafts and encodes",
    "layer-captions": "Captions layer",
    "state-done": "done",
    "pool-light": "probes, lint, stills, QA",
    "pool-light-note": "Short jobs never wait behind long ones.",
    "pool-agent": "station agents and judge",
    "agent-paused-note": "Agent jobs pause with a visible reason when every account is exhausted. Render jobs never pause for this.",
    "creators-title": "Creators",
    "creators-subtitle": "Creator pages hold the profile and its formats. Sample names only in this mock.",
    "open-formats": "Open formats",
    "formats-title": "Format: reel",
    "formats-subtitle": "Preset, playbook, rubric, stations and golden set, each with its version history.",
    "propose-change": "Ask agent to propose",
    "format-preset-title": "Preset and stations",
    "versions-title": "Versions",
    "version-v12-reason": "caption highlight size from review",
    "view-diff": "View diff",
    "undo-version": "Undo",
    "version-v11-reason": "gap rule from golden set",
    "undo-note": "Undo writes a new version that restores the earlier values. History is never rewritten.",
    "dashboard-title": "Dashboard",
    "dashboard-subtitle": "What the owner measures. Approver minutes is lower is better.",
    "metric-minutes": "approver minutes per edit",
    "metric-first-pass": "first pass approval rate",
    "metric-revision-rounds": "revision rounds per station",
    "metric-reels-week": "reels per week",
    "metric-open-issues": "open issues",
    "metric-judge": "judge agreement",
    "proposals-title": "Proposals",
    "proposals-subtitle": "Only the owner decides. Nothing changes a format without a yes here.",
    "proposal-title": "Caption highlight size, reel format",
    "proposal-evidence": "Evidence",
    "proposal-events": "feedback events",
    "replay-title": "Replay test on the last 5 approved edits",
    "proposal-approve": "Approve proposal",
    "proposal-reject": "Reject with reason",
    "proposal-change": "Ask for a change",
    "issues-title": "Issues",
    "issues-subtitle": "Grouped by fingerprint. Each issue gets one verdict.",
    "issue-regressed": "regressed",
    "verdict-fix": "Verdict: fix",
    "issue-open": "open",
    "verdict-needs-info": "Verdict: needs info",
    "empty-issues-title": "No open issues in this filter",
    "empty-issues-text": "Fixed and closed issues stay in the list under another filter.",
    "clear-filter": "Clear filter",
    "final-confirm-title": "Approve final?",
    "final-confirm-text": "This marks the edit done and writes its final version. A later note reopens the station it names.",
    "cancel": "Cancel",
    "confirm-approve": "Approve final",
    "toast-approved": "Approved. The next station has started.",
    "toast-note": "Note added on the selected range.",
    "toast-command": "The agent will show its proposed actions before running them.",
    "toast-take": "Take changed. The cut will be re-planned.",
    "toast-created": "Edit created. Intake has started."
  },
  fa: {
    "nav-inbox": "صندوق ورودی",
    "nav-projects": "پروژه‌ها",
    "nav-queue": "صف",
    "nav-creators": "سازندگان",
    "nav-formats": "قالب‌ها",
    "nav-dashboard": "داشبورد",
    "nav-proposals": "پیشنهادها",
    "nav-issues": "مسئله‌ها",
    "nav-sign-in": "صفحه‌ی ورود",
    "command-label": "جعبه‌ی دستور",
    "command-placeholder": "درخواست خود را در این صفحه بنویسید؛ به فارسی یا انگلیسی",
    "conn-live": "زنده",
    "theme-dark": "حالت تیره",
    "theme-light": "حالت روشن",
    "sign-in-title": "ورود به پنل",
    "sign-in-subtitle": "یک حساب برای همه‌ی پروژه‌های این نمونه کافی است.",
    "email-label": "ایمیل",
    "password-label": "گذرواژه",
    "sign-in-error": "ورود انجام نشد. ایمیل و گذرواژه را بررسی کنید و دوباره تلاش کنید.",
    "sign-in-btn": "ورود",
    "sign-in-hint": "نخستین حساب این نمونه، در همه‌جا مالک است.",
    "inbox-title": "صندوق ورودی",
    "inbox-subtitle": "ایستگاه‌هایی که منتظر شما هستند؛ به ترتیب اولویت، مهلت و زمان انتظار.",
    "new-edit": "تدوین تازه",
    "priority-urgent": "فوری",
    "priority-high": "مهم",
    "priority-normal": "معمولی",
    "priority-low": "کم‌اهمیت",
    "waiting": "در انتظار",
    "ready": "آماده",
    "open": "باز کردن",
    "projects-title": "پروژه‌ها",
    "projects-subtitle": "هر تدوین به یک پروژه تعلق دارد؛ با مالک، اعضا و اولویت.",
    "new-project": "پروژه‌ی تازه",
    "project-subtitle": "اعضا، نقش‌ها، تدوین‌ها و سقف روزانه‌ی زمان. فقط مالک این موارد را ویرایش می‌کند.",
    "members-title": "اعضا",
    "role-owner": "مالک",
    "role-approver": "تأییدکننده",
    "role-operator": "گرداننده",
    "role-viewer": "بیننده",
    "edits-title": "تدوین‌ها",
    "edit-subtitle": "قالب ریل · پروژه‌ی شمال · مهلت",
    "upload-more": "افزودن رسانه",
    "line-progress-title": "پیشرفت خط تولید",
    "edit-note": "ایستگاه‌های ۱ تا ۴ تأیید شده‌اند. زیرنویس منتظر تأیید است.",
    "queue-position-title": "جایگاه در صف",
    "queue-position-label": "پیش‌نویس گرافیک و صدا",
    "jobs-ahead": "کار جلوتر",
    "eta-label": "زمان تقریبی",
    "open-queue": "باز کردن صف",
    "upload-title": "تدوین تازه و بارگذاری",
    "upload-subtitle": "بارگذاری ادامه‌پذیر از گوشی یا رایانه. سرور پیش از آغاز دریافت، فضای دیسک را بررسی می‌کند.",
    "dropzone": "فایل‌ها را اینجا رها کنید یا فایل انتخاب کنید",
    "choose-files": "انتخاب فایل‌ها",
    "upload-resume": "وضعیت ادامه: در ۶۲ درصد متوقف شده و ادامه می‌یابد",
    "upload-progress": "پیشرفت بارگذاری",
    "resume": "ادامه دهید",
    "upload-speed": "در حال بارگذاری با سرعت ۱۸ مگابایت در ثانیه",
    "pause": "توقف",
    "title-label": "عنوان تدوین",
    "format-label": "قالب",
    "format-hint": "قالب، خط ایستگاه‌های این تدوین را مشخص می‌کند.",
    "create-edit": "ایجاد تدوین",
    "script-title": "فیلمنامه",
    "state-awaiting": "در انتظار تأیید",
    "round-label": "دور",
    "script-lines-title": "خط‌ها",
    "read-sheet-title": "برگه‌ی خواندن",
    "read-sheet-hint": "هر صفحه یک خط. با فاصله یا کشیدن به صفحه‌ی بعد می‌روید و پس از بارگذاری، آفلاین هم کار می‌کند.",
    "transcript-title": "متن پیاده‌شده در برابر فیلمنامه",
    "transcript-hint": "واژه‌های ناهماهنگ مشخص شده‌اند. آن‌ها را همین‌جا اصلاح کنید یا تغییر بخواهید.",
    "notes-title": "یادداشت‌ها",
    "no-notes": "هنوز یادداشتی نیست.",
    "approve": "تأیید",
    "request-changes": "درخواست تغییر",
    "next-station": "ایستگاه بعدی",
    "takes-title": "برداشت‌ها",
    "takes-subtitle": "انتخاب عامل با دلیلش مشخص است. برای تغییر مستقیم، روی برداشت دیگری کلیک کنید.",
    "topic-other": "دیگر",
    "rough-title": "برش اولیه",
    "presence": "تأییدکننده‌ی نمونه در حال بازبینی است",
    "release-hold": "رها کردن نگهداری",
    "play": "پخش",
    "step-back": "یک فریم به عقب",
    "step-forward": "یک فریم به جلو",
    "selected-range": "بازه‌ی انتخاب‌شده",
    "cuts-title": "برش‌ها",
    "cut-tighten": "بخش دوم کش می‌آید. آن را کوتاه‌تر کنید.",
    "nudge-back": "یک فریم به عقب جابه‌جا کنید",
    "nudge-forward": "یک فریم به جلو جابه‌جا کنید",
    "progress-title": "پیشرفت پیش‌نویس",
    "layer-base": "لایه‌ی پایه",
    "layer-matte": "بازه‌های ماسک",
    "topic-cut": "برش",
    "note-add-label": "یادداشت تازه روی بازه‌ی انتخاب‌شده",
    "note-add-btn": "افزودن یادداشت",
    "findings-title": "یافته‌ها و داور",
    "finding-range": "بازه‌ی تغییریافته نیازمند بازبینی است",
    "redo-reason-label": "دلیل از نو ساختن",
    "redo": "از نو با دلیل بسازید",
    "look-title": "نما",
    "look-subtitle": "قاب‌های ثابت در هر برش، پیش و پس از اصلاح رنگ.",
    "stills-title": "قاب‌های ثابت در برش‌ها",
    "look-hint": "در فریم ۳۰۰ خیلی تیره است. چهره در نماهای باز پایین است.",
    "grade-title": "اصلاح رنگ",
    "look-preset-label": "نمای آماده",
    "look-preset-hint": "فقط نماهای آماده‌ی این قالب پیشنهاد می‌شوند.",
    "topic-look": "نما",
    "captions-title": "زیرنویس‌ها",
    "state-changed": "بازه‌های تغییریافته مشخص شده‌اند",
    "caption-list-title": "فهرست زیرنویس‌ها",
    "edit-caption": "ویرایش",
    "split-merge": "تقسیم یا ادغام",
    "caption-hint": "اصلاح یک واژه فقط همان بازه را دوباره رندر می‌کند.",
    "caption-style-label": "سبک زیرنویس",
    "caption-style-hint": "محدود به سبک‌های همین قالب است.",
    "finding-caption": "برجسته‌سازی نیازمند بازبینی است",
    "topic-captions": "زیرنویس‌ها",
    "graphics-title": "گرافیک و صدا",
    "graphics-subtitle": "همه‌ی لایه‌ها روی پیش‌نمایش دیده می‌شوند. لایه را خاموش کنید، مسیر را بی‌صدا یا تنها کنید و نشانه را حذف کنید.",
    "cue-list-title": "نشانه‌ها",
    "toggle-layer": "روشن یا خاموش کردن لایه",
    "drop-cue": "حذف نشانه",
    "music-loud": "موسیقی زیر خط دوم بلند است",
    "mute": "بی‌صدا",
    "solo": "تنها",
    "layer-composite": "ترکیب نهایی",
    "running-elapsed": "در حال انجام، زمان سپری‌شده",
    "topic-graphics": "گرافیک",
    "final-title": "نهایی",
    "final-subtitle": "پخش‌کننده‌ی وضوح کامل، نتایج بررسی کیفی و داور، و کاور. تأیید نهایی تنها تأییدی است که پرسش می‌پرسد.",
    "qa-title": "بررسی‌ها",
    "qa-pass": "قبول",
    "qa-export": "بررسی خروجی",
    "qa-cue": "بررسی نشانه‌ها",
    "judge-problem": "داور: کارت روی چهره را پوشانده است",
    "final-note-hint": "یادداشت در ایستگاه نهایی، ایستگاهی را نام می‌برد که دوباره باز می‌شود.",
    "approve-final": "تأیید نهایی",
    "queue-title": "صف",
    "queue-subtitle": "همه‌ی کارهای در حال انجام و در انتظار، بر اساس مخزن، با جایگاه و زمان تقریبی. مالک می‌تواند لغو کند یا پروژه را متوقف کند.",
    "pressure-chip": "فشار میزبان",
    "pressure-text": "فشار میزبان از آستانه گذشته است، پس ادعای کارهای سنگین و پس‌زمینه متوقف شده است. کارهای در حال انجام ادامه می‌یابند.",
    "pool-heavy": "ماسک، عمق و رندرهای نهایی",
    "position-label": "جایگاه",
    "cancel-job": "لغو",
    "layer-encode": "رمزگذاری",
    "pool-render": "پیش‌نمایش‌ها و رمزگذاری‌ها",
    "layer-captions": "لایه‌ی زیرنویس",
    "state-done": "انجام شد",
    "pool-light": "کاوش، بررسی و قاب‌های ثابت",
    "pool-light-note": "کارهای کوتاه هرگز پشت کارهای بلند نمی‌مانند.",
    "pool-agent": "عامل‌های ایستگاه و داور",
    "agent-paused-note": "کارهای عامل وقتی همه‌ی حساب‌ها تمام شده‌اند با دلیل آشکار متوقف می‌شوند. کارهای رندر هرگز به این دلیل متوقف نمی‌شوند.",
    "creators-title": "سازندگان",
    "creators-subtitle": "صفحه‌ی هر سازنده پروفایل و قالب‌های او را نگه می‌دارد. نام‌های این نمونه ساختگی‌اند.",
    "open-formats": "باز کردن قالب‌ها",
    "formats-title": "قالب: ریل",
    "formats-subtitle": "قالب آماده، دستورالعمل، معیار داوری، ایستگاه‌ها و مجموعه‌ی نمونه، هر یک با تاریخچه‌ی نسخه‌ها.",
    "propose-change": "از عامل بخواهید پیشنهاد دهد",
    "format-preset-title": "قالب آماده و ایستگاه‌ها",
    "versions-title": "نسخه‌ها",
    "version-v12-reason": "اندازه‌ی برجسته‌سازی زیرنویس از بازبینی",
    "view-diff": "دیدن تفاوت",
    "undo-version": "بازگردانی",
    "version-v11-reason": "قاعده‌ی فاصله از مجموعه‌ی نمونه",
    "undo-note": "بازگردانی نسخه‌ی تازه‌ای می‌نویسد که مقدارهای پیشین را برمی‌گرداند. تاریخچه هرگز بازنویسی نمی‌شود.",
    "dashboard-title": "داشبورد",
    "dashboard-subtitle": "آنچه مالک اندازه می‌گیرد. دقیقه‌های تأییدکننده هرچه کمتر، بهتر.",
    "metric-minutes": "دقیقه‌های تأییدکننده برای هر تدوین",
    "metric-first-pass": "نرخ تأیید در دور نخست",
    "metric-revision-rounds": "دورهای بازبینی برای هر ایستگاه",
    "metric-reels-week": "ریل در هفته",
    "metric-open-issues": "مسئله‌های باز",
    "metric-judge": "هماهنگی داور با تأییدکننده",
    "proposals-title": "پیشنهادها",
    "proposals-subtitle": "فقط مالک تصمیم می‌گیرد. هیچ تغییری در قالب بدون تأیید شما انجام نمی‌شود.",
    "proposal-title": "اندازه‌ی برجسته‌سازی زیرنویس، قالب ریل",
    "proposal-evidence": "شواهد",
    "proposal-events": "رویداد بازخورد",
    "replay-title": "آزمون بازپخش روی ۵ تدوین تأییدشده‌ی آخر",
    "proposal-approve": "تأیید پیشنهاد",
    "proposal-reject": "رد با دلیل",
    "proposal-change": "درخواست تغییر",
    "issues-title": "مسئله‌ها",
    "issues-subtitle": "گروه‌بندی بر اساس اثرانگشت. هر مسئله یک حکم می‌گیرد.",
    "issue-regressed": "بازگشته",
    "verdict-fix": "حکم: اصلاح",
    "issue-open": "باز",
    "verdict-needs-info": "حکم: نیازمند اطلاعات",
    "empty-issues-title": "در این پالایه مسئله‌ی بازی نیست",
    "empty-issues-text": "مسئله‌های اصلاح‌شده و بسته، زیر پالایه‌ی دیگری در فهرست می‌مانند.",
    "clear-filter": "پاک کردن پالایه",
    "final-confirm-title": "تأیید نهایی انجام شود؟",
    "final-confirm-text": "این کار تدوین را تمام‌شده می‌کند و نسخه‌ی نهایی آن را می‌نویسد. یادداشت بعدی، ایستگاهی را که نام می‌برد دوباره باز می‌کند.",
    "cancel": "انصراف",
    "confirm-approve": "تأیید نهایی",
    "toast-approved": "تأیید شد. ایستگاه بعدی آغاز شده است.",
    "toast-note": "یادداشت روی بازه‌ی انتخاب‌شده افزوده شد.",
    "toast-command": "عامل پیش از اجرا، اقدام‌های پیشنهادی را نشان می‌دهد.",
    "toast-take": "برداشت تغییر کرد. برش دوباره برنامه‌ریزی می‌شود.",
    "toast-created": "تدوین ایجاد شد. دریافت آغاز شده است."
  }
};

let currentLang = "en";
function t(key) {
  return STRINGS[currentLang][key] || STRINGS.en[key] || key;
}

function toast(messageKey) {
  const region = document.getElementById("toast-region");
  const toastElement = document.createElement("div");
  toastElement.className = "toast";
  toastElement.textContent = t(messageKey);
  region.append(toastElement);
  window.setTimeout(() => toastElement.remove(), 4000);
}

/* Language: every marked string swaps, direction flips, and
 * Persian leading comes from the tokens file. Numbers that are
 * data (frames, ids, paths) stay in LTR islands in the markup. */
function applyLanguage(lang) {
  currentLang = lang;
  const root = document.documentElement;
  root.lang = lang;
  document.documentElement.dir = lang === "fa" ? "rtl" : "ltr";
  for (const element of document.querySelectorAll("[data-i18n]")) {
    element.textContent = t(element.dataset.i18n);
  }
  for (const element of document.querySelectorAll("[data-i18n-placeholder]")) {
    element.placeholder = t(element.dataset.i18nPlaceholder);
  }
  for (const element of document.querySelectorAll("[data-i18n-aria]")) {
    element.setAttribute("aria-label", t(element.dataset.i18nAria));
  }
  document.getElementById("lang-toggle").textContent = lang === "fa" ? "EN" : "FA";
  document.getElementById("theme-toggle").textContent = t(
    root.dataset.theme === "dark" ? "theme-light" : "theme-dark",
  );
}

/* Routing: one page visible, focus moves to its heading so keyboard
 * and screen reader users land at the top of the new page. */
function showPage(pageId) {
  let shown = false;
  for (const section of document.querySelectorAll("[data-page]")) {
    const isShown = section.dataset.page === pageId;
    section.classList.toggle("is-visible", isShown);
    if (isShown) shown = true;
  }
  if (!shown) showPage("inbox");
  for (const link of document.querySelectorAll(".nav-link")) {
    link.classList.toggle("is-active", link.getAttribute("href") === "#/" + pageId);
  }
  const heading = document.querySelector('[data-page="' + pageId + '"] h1');
  if (heading) heading.focus({ preventScroll: true });
}
function routeFromHash() {
  const hash = window.location.hash;
  // Hashes that are not routes (the skip link targets #main) must
  // move focus to main, not change page: only "#/" hashes route.
  // On a fresh load at #main or # there is no visible page yet
  // (.page is display:none until showPage adds is-visible), so route
  // to inbox first or a reload renders an empty main area. When a
  // page is already visible, keep it and only move focus to main.
  if (hash && !hash.startsWith("#/")) {
    if (!document.querySelector(".page.is-visible")) showPage("inbox");
    const mainElement = document.getElementById("main");
    if (mainElement) mainElement.focus({ preventScroll: true });
    return;
  }
  const pageId = hash.replace("#/", "") || "inbox";
  showPage(pageId);
}
window.addEventListener("hashchange", routeFromHash);

/* Player demo: frame stepping and play advance the readout only.
 * The real player seeks the proxy by frame (spec sections 8 and 13);
 * no media plays in this mock. */
for (const playerElement of document.querySelectorAll("[data-player]")) {
  const readout = playerElement.querySelector(".js-frame-readout");
  const numbers = readout.textContent.match(/\d+/g).map(Number);
  let currentFrame = numbers[0] || 0;
  const maxFrame = numbers[1] || currentFrame;
  let playTimer = null;
  function renderFrame() {
    readout.textContent =
      (currentLang === "fa" ? "فریم " : "Frame ") + currentFrame + " / " + maxFrame;
  }
  playerElement.addEventListener("click", (event) => {
    const stepButton = event.target.closest(".js-step");
    if (stepButton) {
      currentFrame = Math.min(maxFrame, Math.max(0, currentFrame + Number(stepButton.dataset.frameDelta)));
      renderFrame();
      return;
    }
    const playButton = event.target.closest(".js-play");
    if (playButton) {
      if (playTimer) {
        window.clearInterval(playTimer);
        playTimer = null;
        playButton.textContent = t("play");
      } else {
        playTimer = window.setInterval(() => {
          currentFrame = Math.min(maxFrame, currentFrame + 1);
          renderFrame();
          if (currentFrame >= maxFrame) {
            window.clearInterval(playTimer);
            playTimer = null;
            playButton.textContent = t("play");
          }
        }, 80);
        playButton.textContent = currentLang === "fa" ? "توقف" : "Pause";
      }
    }
  });
  // Step buttons outside the player (cut nudges) land here through
  // their own listener below, sharing this player's readout.
  playerElement.dataset.frameState = "ready";
}

/* Approve, take, note and form demos: feedback only, no server. */
document.addEventListener("click", (event) => {
  if (event.target.closest(".js-approve")) toast("toast-approved");
  const takeCard = event.target.closest(".js-take");
  if (takeCard) {
    const group = takeCard.parentElement;
    for (const card of group.querySelectorAll(".js-take")) {
      const isPicked = card === takeCard;
      card.classList.toggle("is-picked", isPicked);
      card.setAttribute("aria-pressed", String(isPicked));
    }
    toast("toast-take");
  }
  const stepButton = event.target.closest(".js-step");
  if (stepButton && !stepButton.closest("[data-player]")) {
    const section = stepButton.closest("section");
    const readout = section && section.querySelector(".js-frame-readout");
    if (readout) {
      const numbers = readout.textContent.match(/\d+/g).map(Number);
      const nextFrame = Math.min(numbers[1], Math.max(0, numbers[0] + Number(stepButton.dataset.frameDelta)));
      readout.textContent = (currentLang === "fa" ? "فریم " : "Frame ") + nextFrame + " / " + numbers[1];
    }
  }
});
document.addEventListener("submit", (event) => {
  event.preventDefault();
  if (event.target.id === "command-form") toast("toast-command");
  else if (event.target.id === "new-edit-form") toast("toast-created");
  else if (event.target.classList.contains("js-note-form")) {
    const input = event.target.querySelector(".js-note-input");
    const panel = event.target.closest(".notes-panel");
    if (input && input.value.trim() && panel) {
      const noteElement = document.createElement("div");
      noteElement.className = "note";
      const textElement = document.createElement("p");
      textElement.textContent = input.value.trim();
      noteElement.append(textElement);
      panel.insertBefore(noteElement, event.target);
      input.value = "";
    }
    toast("toast-note");
  }
});

/* Final dialog: the only confirmation in the app. Focus returns to
 * the button that opened it, and Escape closes it (spec section 7). */
const finalBackdrop = document.getElementById("final-dialog-backdrop");
const finalOpenButton = document.getElementById("final-approve-open");
function closeFinalDialog() {
  finalBackdrop.classList.remove("is-open");
  finalOpenButton.focus();
}
finalOpenButton.addEventListener("click", () => {
  finalBackdrop.classList.add("is-open");
  document.getElementById("final-dialog-cancel").focus();
});
document.getElementById("final-dialog-cancel").addEventListener("click", closeFinalDialog);
document.getElementById("final-dialog-confirm").addEventListener("click", () => {
  closeFinalDialog();
  toast("toast-approved");
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && finalBackdrop.classList.contains("is-open")) {
    closeFinalDialog();
  }
  // Ctrl K focuses the command box from anywhere (spec section 12).
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k") {
    event.preventDefault();
    document.getElementById("command-box").focus();
  }
});

/* Toggles and progress fill initialisation from aria values, so the
 * no-JS static values and the JS values can never disagree. */
document.getElementById("lang-toggle").addEventListener("click", () => {
  applyLanguage(currentLang === "fa" ? "en" : "fa");
});
document.getElementById("theme-toggle").addEventListener("click", () => {
  const root = document.documentElement;
  root.dataset.theme = root.dataset.theme === "dark" ? "light" : "dark";
  document.getElementById("theme-toggle").textContent = t(
    root.dataset.theme === "dark" ? "theme-light" : "theme-dark",
  );
});
for (const bar of document.querySelectorAll('[role="progressbar"]')) {
  const valueNow = Number(bar.getAttribute("aria-valuenow"));
  if (Number.isFinite(valueNow)) bar.style.setProperty("--fill", String(valueNow / 100));
}

routeFromHash();
