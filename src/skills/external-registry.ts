// Registry skill eksternal BER-PIN (Phase C).
//
// Setiap entri mengikat repo + commit SHA + sha256 per file. Installer hanya
// boleh mengunduh file yang terdaftar di sini lewat fetchPinnedUrl dan HARUS
// memverifikasi sha256 sebelum menulis. Skill eksternal diperlakukan sebagai
// UNTRUSTED: body-nya bisa memuat instruksi, tetapi tidak pernah dieksekusi,
// dan hooks/scripts repo asal tidak diimpor.
//
// Dihasilkan dari data terukur (lihat CHANGELOG rilis terkait).
// Untuk menambah skill: tambahkan entri ber-pin baru (jangan ubah ref lama).

export interface ExternalSkillFile {
  /** Path relatif di dalam paket skill (mis. "references/shared/x.md"). */
  path: string
  sha256: string
  bytes: number
}

export interface ExternalSkillEntry {
  id: string
  repo: string
  /** Commit SHA penuh (bukan branch) — isi tidak bisa berubah diam-diam. */
  ref: string
  license: string
  description: string
  /** Path SKILL.md di repo. */
  skillPath: string
  sha256: string
  bytes: number
  files: readonly ExternalSkillFile[]
  roles: readonly string[]
  notes?: string
}

export const EXTERNAL_SKILLS: readonly ExternalSkillEntry[] = [
  {
    id: "humanizer",
    repo: "blader/humanizer",
    ref: "a7d8ee075f06e624024beac0d4485b179a5e16ab",
    license: "MIT",
    description:
      "Rewrite AI-sounding prose so it reads like the writer without changing what it says.",
    skillPath: "SKILL.md",
    sha256: "27056f29f711f28d4f397cb2d8df448f96fac1fa52d1cf90da4feee17690ff62",
    bytes: 22025,
    files: [],
    roles: ["writer"],
    notes: "Single-file prompt skill (22 KB). Body > 8 KB: read in chunks with skill(offset=...).",
  },
  {
    id: "ponytail-audit",
    repo: "dietrichgebert/ponytail",
    ref: "c01848810e995f356b91dfcf5d1d24fa8c5dda67",
    license: "MIT",
    description: "Audit a codebase for unrequested complexity and dead abstractions.",
    skillPath: "skills/ponytail-audit/SKILL.md",
    sha256: "2b3223a02c386d1263e1b08343cb8eb3a53e444cdafb1d79e26c8ec2a8fcad28",
    bytes: 5417,
    files: [],
    roles: ["reviewer", "security-auditor"],
    notes: "Prompt-only skill; repo hooks are intentionally not imported.",
  },
  {
    id: "ponytail-debt",
    repo: "dietrichgebert/ponytail",
    ref: "c01848810e995f356b91dfcf5d1d24fa8c5dda67",
    license: "MIT",
    description: "Inventory and prioritize technical debt with a minimal plan.",
    skillPath: "skills/ponytail-debt/SKILL.md",
    sha256: "b5ec2762f6ba8c4af9ea7173aa6c9f91b88655a25e43f9de0264f6ce8722b25f",
    bytes: 1769,
    files: [],
    roles: ["reviewer"],
    notes: "Prompt-only skill; repo hooks are intentionally not imported.",
  },
  {
    id: "ponytail-gain",
    repo: "dietrichgebert/ponytail",
    ref: "c01848810e995f356b91dfcf5d1d24fa8c5dda67",
    license: "MIT",
    description: "Measure how much unnecessary code a change removes.",
    skillPath: "skills/ponytail-gain/SKILL.md",
    sha256: "231034a896d6762e4b5c8468287083422c56b499119976ec9f76821f7d083090",
    bytes: 2164,
    files: [],
    roles: ["reviewer"],
    notes: "Prompt-only skill; repo hooks are intentionally not imported.",
  },
  {
    id: "ponytail-help",
    repo: "dietrichgebert/ponytail",
    ref: "c01848810e995f356b91dfcf5d1d24fa8c5dda67",
    license: "MIT",
    description: "Explain how to use ponytail skills.",
    skillPath: "skills/ponytail-help/SKILL.md",
    sha256: "0cabd35229312c8b19dcf1228ac83d33d6ee0f912ff560e4eea29b3d8d79a7c3",
    bytes: 3361,
    files: [],
    roles: [],
    notes: "Prompt-only skill; repo hooks are intentionally not imported.",
  },
  {
    id: "ponytail-review",
    repo: "dietrichgebert/ponytail",
    ref: "c01848810e995f356b91dfcf5d1d24fa8c5dda67",
    license: "MIT",
    description: "Review a diff with the lazy-senior-dev lens: cut what is not needed.",
    skillPath: "skills/ponytail-review/SKILL.md",
    sha256: "d8cd6b9566e0c92907a6fd9a503860a4e332548f4a2c078aba63ab213d5a89da",
    bytes: 5314,
    files: [],
    roles: ["reviewer"],
    notes: "Prompt-only skill; repo hooks are intentionally not imported.",
  },
  {
    id: "ponytail-task-to-pr",
    repo: "dietrichgebert/ponytail",
    ref: "c01848810e995f356b91dfcf5d1d24fa8c5dda67",
    license: "MIT",
    description: "Turn a task into a minimal pull request.",
    skillPath: "skills/ponytail-task-to-pr/SKILL.md",
    sha256: "3ded8e0e8ae80be3cb0558adaeed836d41f807e3ead0fdc7aaeb0f7caec8a844",
    bytes: 8334,
    files: [],
    roles: ["implementer"],
    notes: "Prompt-only skill; repo hooks are intentionally not imported.",
  },
  {
    id: "ponytail",
    repo: "dietrichgebert/ponytail",
    ref: "c01848810e995f356b91dfcf5d1d24fa8c5dda67",
    license: "MIT",
    description:
      "Lazy senior dev mode: simplest, shortest solution that actually works (YAGNI, stdlib first).",
    skillPath: "skills/ponytail/SKILL.md",
    sha256: "9badd22a32e19cb884e46dfa8d3aae82bb81dfa5484105b8b4f0262df823a509",
    bytes: 3496,
    files: [],
    roles: ["reviewer", "implementer"],
    notes: "Prompt-only skill; repo hooks are intentionally not imported.",
  },
  {
    id: "code-review-and-quality",
    repo: "addyosmani/agent-skills",
    ref: "57d90c8b288b6d87787e6451f24af6e095ef4488",
    license: "MIT",
    description:
      "Multi-axis code review (correctness, readability, architecture, security, performance).",
    skillPath: "skills/code-review-and-quality/SKILL.md",
    sha256: "56a436f56ccc9863081f57ea779f7a8c5b043eab13c3031240d23582d849313d",
    bytes: 21762,
    files: [
      {
        path: "references/shared/agent-first-clis.md",
        sha256: "3ed1e7200a9abde33a251b9b3f3df5d0886145cf89858829c915f70c9203cb60",
        bytes: 4812,
      },
      {
        path: "references/shared/performance-checklist.md",
        sha256: "ce946457d4a502846e781a2747cf6af50bcc79b1957a66dc024f50557e8982e1",
        bytes: 13292,
      },
      {
        path: "references/shared/security-checklist.md",
        sha256: "594615c28ae13b90c53bf723aa5d43fd96dc2f0e707b3f56727dc91243a2815a",
        bytes: 14993,
      },
    ],
    roles: ["reviewer"],
    notes: "Curated subset from addyosmani/agent-skills; hooks/commands/personas are not imported.",
  },
  {
    id: "code-simplification",
    repo: "addyosmani/agent-skills",
    ref: "57d90c8b288b6d87787e6451f24af6e095ef4488",
    license: "MIT",
    description: "Simplify code for clarity without changing behavior.",
    skillPath: "skills/code-simplification/SKILL.md",
    sha256: "e13b433345e6bf425c3625442ac1b3507b371c18d7ea3e3db822da7a7f742a29",
    bytes: 13719,
    files: [],
    roles: ["reviewer", "implementer"],
    notes: "Curated subset from addyosmani/agent-skills; hooks/commands/personas are not imported.",
  },
  {
    id: "security-and-hardening",
    repo: "addyosmani/agent-skills",
    ref: "57d90c8b288b6d87787e6451f24af6e095ef4488",
    license: "MIT",
    description: "Harden code against vulnerabilities; audit input handlers and trust boundaries.",
    skillPath: "skills/security-and-hardening/SKILL.md",
    sha256: "61eb8050566ffab5ab0f891c247cacae615f685b83f0d9e02283561761ea692b",
    bytes: 17595,
    files: [
      {
        path: "references/hardening-patterns.md",
        sha256: "873ee9a5a7471c09e828923975acb5f2acde3ccabbe53f6d68380e3f8c7508a5",
        bytes: 14097,
      },
      {
        path: "references/shared/security-checklist.md",
        sha256: "594615c28ae13b90c53bf723aa5d43fd96dc2f0e707b3f56727dc91243a2815a",
        bytes: 14993,
      },
    ],
    roles: ["security-auditor"],
    notes: "Curated subset from addyosmani/agent-skills; hooks/commands/personas are not imported.",
  },
  {
    id: "test-driven-development",
    repo: "addyosmani/agent-skills",
    ref: "57d90c8b288b6d87787e6451f24af6e095ef4488",
    license: "MIT",
    description: "Drive development with tests using red-green-refactor.",
    skillPath: "skills/test-driven-development/SKILL.md",
    sha256: "e091e4569a448c03bce50e2eef565f10c04a24d58392b454ae625804132f2ac0",
    bytes: 16985,
    files: [
      {
        path: "references/shared/testing-patterns.md",
        sha256: "8607fda9150f639eae3097d322399e08c5978cce56fe3a3c6291553cb89edf88",
        bytes: 7543,
      },
    ],
    roles: ["implementer", "test-engineer"],
    notes: "Curated subset from addyosmani/agent-skills; hooks/commands/personas are not imported.",
  },
  {
    id: "incremental-implementation",
    repo: "addyosmani/agent-skills",
    ref: "57d90c8b288b6d87787e6451f24af6e095ef4488",
    license: "MIT",
    description: "Deliver changes incrementally in thin, verifiable slices.",
    skillPath: "skills/incremental-implementation/SKILL.md",
    sha256: "91364c5768309c0787a17f017de877cab40d199f1c2f320b007fc1f05188da72",
    bytes: 9630,
    files: [
      {
        path: "references/shared/definition-of-done.md",
        sha256: "d1c75d2ae65d2c7a9cd01f93fa8de63e00e75f2fe5d08be224d576157054dcee",
        bytes: 3798,
      },
    ],
    roles: ["implementer"],
    notes: "Curated subset from addyosmani/agent-skills; hooks/commands/personas are not imported.",
  },
  {
    id: "debugging-and-error-recovery",
    repo: "addyosmani/agent-skills",
    ref: "57d90c8b288b6d87787e6451f24af6e095ef4488",
    license: "MIT",
    description: "Systematic root-cause debugging when tests fail or builds break.",
    skillPath: "skills/debugging-and-error-recovery/SKILL.md",
    sha256: "1d3cf0730acb9d03f924689c9cde5f4f1afdc3d05cc6153a5e318299f8aa8db4",
    bytes: 11317,
    files: [
      {
        path: "references/shared/agent-first-clis.md",
        sha256: "3ed1e7200a9abde33a251b9b3f3df5d0886145cf89858829c915f70c9203cb60",
        bytes: 4812,
      },
    ],
    roles: ["implementer", "debugger"],
    notes: "Curated subset from addyosmani/agent-skills; hooks/commands/personas are not imported.",
  },
  {
    id: "planning-and-task-breakdown",
    repo: "addyosmani/agent-skills",
    ref: "57d90c8b288b6d87787e6451f24af6e095ef4488",
    license: "MIT",
    description: "Break work into ordered, verifiable tasks.",
    skillPath: "skills/planning-and-task-breakdown/SKILL.md",
    sha256: "79a81f25f4e32ad94fb654e6fa85f63cc69455f1ff2edc8704647d4e0d6c23e1",
    bytes: 10678,
    files: [
      {
        path: "references/shared/definition-of-done.md",
        sha256: "d1c75d2ae65d2c7a9cd01f93fa8de63e00e75f2fe5d08be224d576157054dcee",
        bytes: 3798,
      },
    ],
    roles: ["planner", "reviewer"],
    notes: "Curated subset from addyosmani/agent-skills; hooks/commands/personas are not imported.",
  },
  {
    id: "frontend-ui-engineering",
    repo: "addyosmani/agent-skills",
    ref: "57d90c8b288b6d87787e6451f24af6e095ef4488",
    license: "MIT",
    description: "Build production-quality, accessible, responsive user-facing UIs.",
    skillPath: "skills/frontend-ui-engineering/SKILL.md",
    sha256: "f433fd2f53ed5310855e6c4135a0ba073818f2266e92f64b4ad561da046ff21a",
    bytes: 12573,
    files: [
      {
        path: "references/shared/accessibility-checklist.md",
        sha256: "290870b5d6b00d4e359c28c0fb98ea5ac625cd651bde3cbe276d61a39e69d743",
        bytes: 5569,
      },
    ],
    roles: ["frontend-reviewer", "implementer"],
    notes: "Curated subset from addyosmani/agent-skills; hooks/commands/personas are not imported.",
  },
  {
    id: "accessibility-engineering",
    repo: "addyosmani/agent-skills",
    ref: "57d90c8b288b6d87787e6451f24af6e095ef4488",
    license: "MIT",
    description: "Audit and remediate WCAG 2.2 AA conformance issues.",
    skillPath: "skills/accessibility-engineering/SKILL.md",
    sha256: "75890ff5b6ec110606d023905a2905294b5fd87de60ae7b5f675099ee24dcebe",
    bytes: 7846,
    files: [
      {
        path: "references/shared/accessibility-checklist.md",
        sha256: "290870b5d6b00d4e359c28c0fb98ea5ac625cd651bde3cbe276d61a39e69d743",
        bytes: 5569,
      },
    ],
    roles: ["frontend-reviewer", "reviewer"],
    notes: "Curated subset from addyosmani/agent-skills; hooks/commands/personas are not imported.",
  },
  {
    id: "documentation-and-adrs",
    repo: "addyosmani/agent-skills",
    ref: "57d90c8b288b6d87787e6451f24af6e095ef4488",
    license: "MIT",
    description: "Record decisions and documentation; detect documentation drift.",
    skillPath: "skills/documentation-and-adrs/SKILL.md",
    sha256: "e346deb22a9aa12f1983663a8c36b463f6a3ab4281d9005f3a03f86b99e5cad9",
    bytes: 13675,
    files: [],
    roles: ["writer", "reviewer"],
    notes: "Curated subset from addyosmani/agent-skills; hooks/commands/personas are not imported.",
  },
]

export function findExternalEntry(nameOrId: string): ExternalSkillEntry | undefined {
  const want = nameOrId.trim().toLowerCase().replace(/^\//, "")
  if (!want) return undefined
  return EXTERNAL_SKILLS.find((e) => e.id === want)
}
