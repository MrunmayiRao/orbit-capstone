// Product & Domain Rulebook v1.1: constants, thresholds and the 15 Stay-Interview prompts.
// Section numbers in comments refer to the rulebook.

export const MIN_COHORT = 5; // Section 1.2
export const RED_ABOVE = 20.0; // Section 2.1
export const AMBER_FROM = 10.0;
export const OTHER = "Other Teams (Aggregated)";
export const MASK_MESSAGE =
  "Cohort size below privacy threshold (n < 5). Broaden filters to view aggregated insights.";
export const REPLACEMENT_COST_SHARE = 0.5; // Section 3.1
export const LAKH = 100_000;
export const DEMO_SEED = 28; // synthetic sandbox population (not the training baseline)

export type Rag = "RED" | "AMBER" | "GREEN";

export const RAG: Record<Rag, { hex: string; bg: string; fg: string; bd: string; name: string }> = {
  RED: { hex: "#EF4444", bg: "#FEE2E2", fg: "#991B1B", bd: "#FCA5A5", name: "Critical" },
  AMBER: { hex: "#F59E0B", bg: "#FEF3C7", fg: "#92400E", bd: "#FCD34D", name: "Watchlist" },
  GREEN: { hex: "#10B981", bg: "#DCFCE7", fg: "#166534", bd: "#86EFAC", name: "Healthy" },
};

export const ACTION: Record<Rag, string> = {
  RED: "Mandatory HRBP + Manager review within 7 days; initiate Stay Interviews and a workload/pay audit.",
  AMBER: "Manager-led team pulse check and targeted Stay Interviews within 14 days.",
  GREEN: "Standard quarterly check-ins and growth conversations.",
};

export type DriverKey = "compensation" | "growth" | "overtime" | "manager" | "early_tenure";

export type FeatureKey =
  | "tenure_years"
  | "ctc_peer_ratio"
  | "manager_attrition_rate"
  | "overtime_load_proxy"
  | "months_since_promotion_proxy";

export interface DriverSpec {
  name: string;
  feature: FeatureKey;
  sign: 1 | -1; // +1 when a higher value is adverse, -1 when a lower value is adverse
  driverColumn?: "promotion_signal";
  source: string[]; // mapping fields that carry this signal
  prompts: [string, string, string];
  focus: string;
  focusWhy: string;
  focusDo: string;
  tips: [string, string, string];
}

// Section 4, in canonical tie-break order (a) to (e).
export const DRIVERS: Record<DriverKey, DriverSpec> = {
  compensation: {
    name: "Compensation / Higher Pay",
    feature: "ctc_peer_ratio",
    sign: -1,
    source: ["annual_ctc"],
    prompts: [
      "Beyond your fixed pay, which part of your current total rewards—whether shift allowances, health cover for parents, or performance incentives—actually makes the biggest difference to you right now?",
      "When you compare the effort and accountability you've taken on over the last six months with how you're currently rewarded, where do you feel the biggest gap is?",
      "If we aren't able to revise base pay outside the annual appraisal cycle, what kind of spot recognition, skill-upskilling sponsorship, or variable bonus would make you feel genuinely valued this quarter?",
    ],
    focus: "Recognition and rewards",
    focusWhy: "People may feel their effort and their rewards have drifted apart.",
    focusDo:
      "Ask what people value most in their total rewards, recognise good work this week, and take pay questions to your HR partner.",
    tips: [
      "Listen for what matters besides base pay. Note it down without judging it.",
      "Don't defend the current package. Ask for one recent example.",
      "Don't promise money. Say what you will take to HR, and by when.",
    ],
  },
  growth: {
    name: "Career Growth / No Promotion",
    feature: "months_since_promotion_proxy",
    sign: 1,
    driverColumn: "promotion_signal",
    source: ["promotion", "tenure_years", "join_date"],
    prompts: [
      "Looking ahead 12 months, what is one specific role, skill stack, or leadership responsibility you want to build—and what is currently stopping you from getting exposure to it here?",
      "Do you feel you have a clear, transparent picture of what exact milestones you need to hit for your next promotion or band progression?",
      "If you could shadow another function or take on a stretch assignment for 20% of your week without hurting your core deliverables, what kind of work would energize you most?",
    ],
    focus: "Career growth and next steps",
    focusWhy: "People may not see what comes next for them here.",
    focusDo: "Agree one growth goal with each person and make next-level expectations explicit in your 1-on-1s.",
    tips: [
      "Aim for one specific skill or role, not a general wish to grow.",
      "If the milestones are unclear to you too, say so and get them from HR.",
      "Pick one small stretch task you can actually start this month.",
    ],
  },
  overtime: {
    name: "Shift Timings / Overtime / Work-Life Balance",
    feature: "overtime_load_proxy",
    sign: 1,
    source: ["overtime"],
    prompts: [
      "How is your current shift roster or weekend schedule affecting your personal commitments and commute—and what one small tweak to roster planning would give you more breathing room?",
      "Over the past month, how often have you felt forced to stretch beyond your shift hours just to meet daily targets or SLAs, and what is causing that bottleneck?",
      "When you log off or leave the floor for the day, do you feel you can genuinely disconnect, or are after-hours pings and follow-ups spilling into your personal time?",
    ],
    focus: "Workload and shift balance",
    focusWhy: "The team may be carrying more extra hours than is sustainable.",
    focusDo: "Review weekend shift rotation and after-hours escalations, and remove one recurring cause of late finishes.",
    tips: [
      "Look for one roster tweak you can approve yourself.",
      "Focus on the bottleneck, not on how the person manages their time.",
      "Check your own after-hours messages first. People copy what you do.",
    ],
  },
  manager: {
    name: "Manager / Work Environment",
    feature: "manager_attrition_rate",
    sign: 1,
    source: ["manager"],
    prompts: [
      "As your manager, what is one thing I am currently doing that helps you do your best work—and what is one habit of mine that unintentionally creates friction or stress for you?",
      "On days when escalations, sprint deadlines, or floor targets get overwhelming, how supported do you feel by me and the rest of the team?",
      "When you spot a broken process or an unfair workload distribution, how comfortable do you feel flagging it openly without worrying about pushback?",
    ],
    focus: "Support and team environment",
    focusWhy: "The team may need more day-to-day support and room to speak up.",
    focusDo: "Hold regular 1-on-1s, ask for feedback on how you work together, and visibly act on one suggestion.",
    tips: [
      "Thank them for the answer, whatever it is. Don't explain or justify.",
      "Ask about one recent busy day so the answer stays concrete.",
      "Close the loop: tell the team what you changed because someone spoke up.",
    ],
  },
  early_tenure: {
    name: "Early Tenure Onboarding",
    feature: "tenure_years",
    sign: -1,
    source: ["tenure_years", "join_date"],
    prompts: [
      "Comparing what was described to you during your interviews with your actual day-to-day work over the past few weeks, what has been the biggest surprise—good or bad?",
      "When you get stuck on a tool, process, or customer query during your shift, do you know exactly who to turn to without feeling hesitant about asking 'basic' questions?",
      "Thinking back to your first few weeks here, is there any part of our training or handover that felt rushed, where a quick refresher session right now would boost your confidence?",
    ],
    focus: "Settling in new joiners",
    focusWhy: "Newer team members may still be finding their feet.",
    focusDo: "Give each new joiner a named buddy and schedule a short refresher on the tools they use most.",
    tips: [
      "Treat surprises as feedback on hiring and handover, not on the person.",
      "Name one go-to person before the conversation ends.",
      "Book the refresher during the conversation itself.",
    ],
  },
};

export const DRIVER_ORDER: DriverKey[] = ["compensation", "growth", "overtime", "manager", "early_tenure"];

// Free-text exit reasons are reduced to these five tags on arrival.
export const EXIT_REASON_PATTERNS: [DriverKey, RegExp][] = [
  ["compensation", /\b(pay|salary|compensat\w*|ctc|remunerat\w*|hike|money|better offer)\b/],
  ["growth", /\b(career|growth|promot\w*|progression)\b/],
  ["overtime", /\b(shift\w*|overtime|work ?life|wlb|workload|long hours|working hours|roster|burnout)\b/],
  ["manager", /\b(manager\w*|supervis\w*|culture|work environment|leadership|toxic)\b/],
  ["early_tenure", /\b(early tenure|onboard\w*|training|job mismatch|role mismatch)\b/],
];

export const MAPPING_FIELDS: Record<string, string> = {
  team: "Team / Unit",
  department: "Department",
  location: "Location",
  manager: "Manager",
  tenure_years: "Tenure",
  annual_ctc: "Annual CTC",
  attrition_flag: "Attrition status",
  exit_reason: "Exit reason",
  exit_month: "Exit date",
  role: "Role",
  overtime: "Overtime",
  promotion: "Last promotion",
};

export const LABEL_FIELDS = ["team", "department", "location", "role"] as const; // their values can appear on screen

export const CLIMATE: Record<Rag, [string, string, string]> = {
  RED: [
    "Your team needs your attention now",
    "Several signs suggest people may be reconsidering their place here. This is fixable, and early, honest conversations make the biggest difference.",
    "Meet your HR partner and start stay interviews within 7 days.",
  ],
  AMBER: [
    "Your team is steady, with some early strain",
    "Most things are working, but a few pressure points are building. A little attention now can stop them from growing.",
    "Run a quick team pulse check and start stay interviews within 14 days.",
  ],
  GREEN: [
    "Your team is in good shape",
    "The team looks settled. Keep doing what works, and keep talking about growth.",
    "Continue your quarterly check-ins and growth conversations.",
  ],
};
