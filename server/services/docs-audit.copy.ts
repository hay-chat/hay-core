/**
 * Human-readable text of the documentation audit (Help Score), per language.
 *
 * Only prose lives here. Two markers stay in English in every language because the
 * report page (hay-website) and the PDF (hay-backoffice) parse them and render their
 * own translated label: the "Missing: " prefix on missing-topic titles and the
 * "(critical|important|nice_to_have)" suffix on their details.
 *
 * @module services/docs-audit.copy
 */

export const AUDIT_LANGUAGES = ["en", "pt"] as const;
export type AuditLanguage = (typeof AUDIT_LANGUAGES)[number];

export type DimensionKey = "coverage" | "contentQuality" | "informationArchitecture";

/** Parsed by the report page and the PDF; do not translate. */
const MISSING_PREFIX = "Missing: ";

export interface DocsAuditCopy {
  dimensions: Record<DimensionKey, string>;
  emptySummary: string;
  untitled: string;
  rootSection: string;
  unknownProduct: string;
  grade: (score: number) => string;
  summary: (
    score: number,
    grade: string,
    best: { name: string; score: number },
    worst: { name: string; score: number },
  ) => string;
  fallback: { title: string; detail: string };
  coverage: {
    wellCoveredTitle: (topic: string) => string;
    partialTitle: (topic: string) => string;
    wellCoveredDetail: (pages: number) => string;
    partialDetail: string;
    /** A topic found only on a page the audit did not read (see docs-audit-unread). */
    notReadDetail: string;
    missingTitle: (topic: string) => string;
    missingDetail: (reason: string, importance: string) => string;
  };
  content: {
    structured: { title: string; detail: (pct: number) => string };
    unstructured: { title: string; detail: (pct: number) => string };
    visual: { title: string; detail: (pct: number) => string };
    fewVisual: { title: string; detail: (pct: number) => string };
    code: { title: string; detail: (pct: number) => string };
    limitedCode: { title: string; detail: (pct: number) => string };
    thin: { title: string; detail: (words: number) => string };
    lengthy: { title: string; detail: (words: number) => string };
    goodDepth: { title: string; detail: (words: number) => string };
    stubs: { title: (n: number) => string; detail: string };
    recImages: string;
    recHeadings: string;
    recLists: string;
    recCode: string;
    recStubs: (n: number) => string;
  };
  architecture: {
    noUrls: { title: string; detail: string };
    goodDepth: { title: string; detail: (depth: number) => string };
    deep: { title: string; detail: (depth: number) => string };
    flat: { title: string; detail: (depth: number) => string };
    sections: { title: string; detail: (n: number, list: string) => string };
    fewSections: { title: string; detail: (n: number) => string };
    manySections: { title: string; detail: (n: number) => string };
    goodLinks: { title: string; detail: (ratio: number) => string };
    moderateLinks: { title: string; detail: (ratio: number) => string };
    lowLinks: { title: string; detail: (ratio: number) => string };
    consistentNaming: { title: string; detail: string };
    inconsistentNaming: { title: string; detail: (dashes: number, underscores: number) => string };
    recFlatten: string;
    recLinks: string;
    recNaming: string;
    recSections: string;
    recMaxDepth: (depth: number) => string;
  };
  /**
   * Appended to an LLM prompt so its free-text answers come back in this language.
   * Empty for English, so English prompts are exactly what they were.
   */
  llmInstruction: (textFields: string[], keepEnglish: string[]) => string;
}

// ─── English (the original strings; do not edit without checking consumers) ──

const en: DocsAuditCopy = {
  dimensions: {
    coverage: "Coverage & Gaps",
    contentQuality: "Content Quality",
    informationArchitecture: "Information Architecture",
  },
  emptySummary: "No documents found to analyze.",
  untitled: "Untitled",
  rootSection: "root",
  unknownProduct: "Unknown product",
  grade: (score) =>
    score >= 80 ? "excellent" : score >= 60 ? "good" : score >= 40 ? "needs improvement" : "poor",
  summary: (score, grade, best, worst) =>
    `Your documentation scores ${score}/100 (${grade}). Strongest area: ${best.name} (${best.score}/100). Most room for improvement: ${worst.name} (${worst.score}/100).`,
  fallback: {
    title: "Analysis incomplete",
    detail: "Could not fully analyze this dimension. Score is estimated based on available data.",
  },
  coverage: {
    wellCoveredTitle: (topic) => `${topic}`,
    partialTitle: (topic) => `${topic} (partial)`,
    wellCoveredDetail: (pages) => `Well documented across ${pages} page(s).`,
    partialDetail: `Partially covered. Consider expanding coverage.`,
    notReadDetail: `Found on your site, on a page this report did not read. Not counted as a gap.`,
    missingTitle: (topic) => `${MISSING_PREFIX}${topic}`,
    missingDetail: (reason, importance) => `${reason} (${importance})`,
  },
  content: {
    structured: {
      title: "Well-structured content",
      detail: (pct) => `${pct}% of pages use proper headings for organization.`,
    },
    unstructured: {
      title: "Lacking structure",
      detail: (pct) =>
        `Only ${pct}% of pages use proper headings. Well-structured content is easier to scan.`,
    },
    visual: {
      title: "Visual content present",
      detail: (pct) => `${pct}% of pages include images or diagrams.`,
    },
    fewVisual: {
      title: "Few visual aids",
      detail: (pct) =>
        `Only ${pct}% of pages include images. Visual aids significantly improve comprehension.`,
    },
    code: {
      title: "Code examples included",
      detail: (pct) => `${pct}% of pages include code examples.`,
    },
    limitedCode: {
      title: "Limited code examples",
      detail: (pct) =>
        `Only ${pct}% of pages include code examples. Consider adding more practical examples.`,
    },
    thin: {
      title: "Thin content",
      detail: (words) =>
        `Average page length is ${words} words. Pages under 150 words may lack sufficient detail.`,
    },
    lengthy: {
      title: "Lengthy pages",
      detail: (words) =>
        `Average page length is ${words} words. Consider breaking long pages into smaller, focused topics.`,
    },
    goodDepth: {
      title: "Good content depth",
      detail: (words) => `Average page length is ${words} words.`,
    },
    stubs: {
      title: (n) => `${n} pages under 100 words`,
      detail: "Very short pages may be stubs or placeholders that need expansion.",
    },
    recImages:
      "Add screenshots, diagrams, or illustrations to at least 30% of your documentation pages.",
    recHeadings: "Use H2 and H3 headings to break content into scannable sections.",
    recLists:
      "Use bullet points and numbered lists for step-by-step instructions and feature lists.",
    recCode: "Include code examples and snippets to illustrate key concepts.",
    recStubs: (n) => `Expand the ${n} pages that have fewer than 100 words.`,
  },
  architecture: {
    noUrls: {
      title: "No URL structure available",
      detail:
        "Could not analyze URL structure. Documents were uploaded rather than crawled from a website.",
    },
    goodDepth: {
      title: "Good URL depth",
      detail: (depth) =>
        `Average URL depth is ${depth.toFixed(1)} levels. URLs are neither too flat nor too deeply nested.`,
    },
    deep: {
      title: "Deep URL nesting",
      detail: (depth) =>
        `Average URL depth is ${depth.toFixed(1)} levels. Deeply nested pages can be hard to find and navigate.`,
    },
    flat: {
      title: "Flat URL structure",
      detail: (depth) =>
        `Average URL depth is ${depth.toFixed(1)} levels. Some categorization could improve discoverability.`,
    },
    sections: {
      title: "Well-organized sections",
      detail: (n, list) => `Content is organized into ${n} top-level sections: ${list}.`,
    },
    fewSections: {
      title: "Few content sections",
      detail: (n) =>
        `Only ${n} top-level sections found. Consider grouping content into more categories.`,
    },
    manySections: {
      title: "Many top-level sections",
      detail: (n) =>
        `${n} top-level sections may be overwhelming. Consider consolidating into 5-8 main categories.`,
    },
    goodLinks: {
      title: "Good cross-linking",
      detail: (ratio) =>
        `Pages reference each other frequently (${ratio.toFixed(1)} cross-links per page on average).`,
    },
    moderateLinks: {
      title: "Moderate cross-linking",
      detail: (ratio) =>
        `${ratio.toFixed(1)} cross-links per page. Adding more internal links helps users discover related content.`,
    },
    lowLinks: {
      title: "Low cross-linking",
      detail: (ratio) =>
        `Only ${ratio.toFixed(1)} cross-links per page. Pages appear isolated — link related topics to each other.`,
    },
    consistentNaming: {
      title: "Consistent URL naming",
      detail: "URLs use a consistent naming convention.",
    },
    inconsistentNaming: {
      title: "Inconsistent URL naming",
      detail: (dashes, underscores) =>
        `URLs mix dashes (${dashes} pages) and underscores (${underscores} pages). Pick one convention.`,
    },
    recFlatten: "Flatten your URL structure to 2-3 levels deep for better navigation.",
    recLinks: "Add internal links between related documentation pages to improve discoverability.",
    recNaming: "Standardize URL naming to use either dashes or underscores consistently.",
    recSections:
      "Organize content into logical sections (e.g., Getting Started, Guides, API Reference, FAQ).",
    recMaxDepth: (depth) =>
      `Some pages are ${depth} levels deep. Consider restructuring to reduce maximum nesting.`,
  },
  llmInstruction: () => "",
};

// ─── Brazilian Portuguese ────────────────────────────────────────────────────

const ptNumber = (n: number) => n.toLocaleString("pt-BR");
const ptFixed1 = (n: number) =>
  n.toLocaleString("pt-BR", { minimumFractionDigits: 1, maximumFractionDigits: 1 });
const ptPages = (n: number) => `${ptNumber(n)} ${n === 1 ? "página" : "páginas"}`;

const pt: DocsAuditCopy = {
  dimensions: {
    coverage: "Cobertura e lacunas",
    contentQuality: "Qualidade do conteúdo",
    informationArchitecture: "Arquitetura da informação",
  },
  emptySummary: "Nenhum documento encontrado para analisar.",
  untitled: "Sem título",
  rootSection: "raiz",
  unknownProduct: "Produto desconhecido",
  grade: (score) =>
    score >= 80 ? "excelente" : score >= 60 ? "boa" : score >= 40 ? "precisa melhorar" : "fraca",
  summary: (score, grade, best, worst) =>
    `A sua documentação tem nota ${score}/100 (${grade}). Ponto mais forte: ${best.name} (${best.score}/100). Onde há mais para melhorar: ${worst.name} (${worst.score}/100).`,
  fallback: {
    title: "Análise incompleta",
    detail:
      "Não foi possível analisar esta dimensão por completo. A nota é uma estimativa com base nos dados disponíveis.",
  },
  coverage: {
    wellCoveredTitle: (topic) => `${topic}`,
    partialTitle: (topic) => `${topic} (parcial)`,
    wellCoveredDetail: (pages) => `Bem documentado em ${ptPages(pages)}.`,
    partialDetail: "Coberto só em parte. Vale ampliar a cobertura.",
    notReadDetail:
      "Existe no seu site, em uma página que este relatório não leu. Não conta como lacuna.",
    missingTitle: (topic) => `${MISSING_PREFIX}${topic}`,
    missingDetail: (reason, importance) => `${reason} (${importance})`,
  },
  content: {
    structured: {
      title: "Conteúdo bem estruturado",
      detail: (pct) => `${pct}% das páginas usam títulos para organizar o conteúdo.`,
    },
    unstructured: {
      title: "Falta estrutura",
      detail: (pct) =>
        `Só ${pct}% das páginas usam títulos. Um conteúdo bem estruturado é mais fácil de escanear.`,
    },
    visual: {
      title: "Tem conteúdo visual",
      detail: (pct) => `${pct}% das páginas têm imagens ou diagramas.`,
    },
    fewVisual: {
      title: "Poucos recursos visuais",
      detail: (pct) =>
        `Só ${pct}% das páginas têm imagens. Recursos visuais ajudam muito a entender o conteúdo.`,
    },
    code: {
      title: "Tem exemplos de código",
      detail: (pct) => `${pct}% das páginas têm exemplos de código.`,
    },
    limitedCode: {
      title: "Poucos exemplos de código",
      detail: (pct) =>
        `Só ${pct}% das páginas têm exemplos de código. Vale incluir mais exemplos práticos.`,
    },
    thin: {
      title: "Conteúdo raso",
      detail: (words) =>
        `As páginas têm em média ${ptNumber(words)} palavras. Páginas com menos de 150 palavras podem não ter detalhes suficientes.`,
    },
    lengthy: {
      title: "Páginas longas",
      detail: (words) =>
        `As páginas têm em média ${ptNumber(words)} palavras. Vale dividir as páginas longas em temas menores e mais focados.`,
    },
    goodDepth: {
      title: "Boa profundidade de conteúdo",
      detail: (words) => `As páginas têm em média ${ptNumber(words)} palavras.`,
    },
    stubs: {
      title: (n) => `${ptPages(n)} com menos de 100 palavras`,
      detail:
        "Páginas muito curtas podem ser rascunhos ou espaços reservados que precisam de mais conteúdo.",
    },
    recImages:
      "Adicione capturas de tela, diagramas ou ilustrações a pelo menos 30% das páginas da documentação.",
    recHeadings: "Use títulos H2 e H3 para dividir o conteúdo em seções fáceis de escanear.",
    recLists:
      "Use listas com marcadores e listas numeradas para instruções passo a passo e listas de recursos.",
    recCode: "Inclua exemplos e trechos de código para ilustrar os conceitos principais.",
    recStubs: (n) =>
      n === 1
        ? "Amplie a página que tem menos de 100 palavras."
        : `Amplie as ${ptNumber(n)} páginas que têm menos de 100 palavras.`,
  },
  architecture: {
    noUrls: {
      title: "Estrutura de URLs indisponível",
      detail:
        "Não foi possível analisar a estrutura de URLs. Os documentos foram enviados como arquivos, não lidos de um site.",
    },
    goodDepth: {
      title: "Boa profundidade de URLs",
      detail: (depth) =>
        `As URLs têm em média ${ptFixed1(depth)} níveis. Elas não são nem rasas nem aninhadas demais.`,
    },
    deep: {
      title: "URLs aninhadas demais",
      detail: (depth) =>
        `As URLs têm em média ${ptFixed1(depth)} níveis. Páginas muito aninhadas são difíceis de encontrar e de navegar.`,
    },
    flat: {
      title: "Estrutura de URLs rasa",
      detail: (depth) =>
        `As URLs têm em média ${ptFixed1(depth)} níveis. Organizar as páginas em categorias facilitaria encontrar o conteúdo.`,
    },
    sections: {
      title: "Seções bem organizadas",
      detail: (n, list) => `O conteúdo está organizado em ${n} seções principais: ${list}.`,
    },
    fewSections: {
      title: "Poucas seções de conteúdo",
      detail: (n) =>
        `${n === 1 ? "Só 1 seção principal encontrada" : `Só ${n} seções principais encontradas`}. Vale agrupar o conteúdo em mais categorias.`,
    },
    manySections: {
      title: "Seções principais demais",
      detail: (n) =>
        `${n} seções principais podem confundir quem procura algo. Vale juntá-las em 5 a 8 categorias principais.`,
    },
    goodLinks: {
      title: "Bons links internos",
      detail: (ratio) =>
        `As páginas apontam umas para as outras com frequência (${ptFixed1(ratio)} links internos por página, em média).`,
    },
    moderateLinks: {
      title: "Links internos moderados",
      detail: (ratio) =>
        `${ptFixed1(ratio)} links internos por página. Mais links internos ajudam as pessoas a encontrar conteúdo relacionado.`,
    },
    lowLinks: {
      title: "Poucos links internos",
      detail: (ratio) =>
        `Só ${ptFixed1(ratio)} links internos por página. As páginas parecem isoladas: ligue os temas relacionados entre si.`,
    },
    consistentNaming: {
      title: "Nomes de URL consistentes",
      detail: "As URLs seguem um padrão de nomes consistente.",
    },
    inconsistentNaming: {
      title: "Nomes de URL inconsistentes",
      detail: (dashes, underscores) =>
        `As URLs misturam hifens (${ptPages(dashes)}) e sublinhados (${ptPages(underscores)}). Escolha um padrão só.`,
    },
    recFlatten: "Reduza a estrutura de URLs para 2 ou 3 níveis, para facilitar a navegação.",
    recLinks:
      "Adicione links internos entre páginas relacionadas da documentação, para as pessoas encontrarem o conteúdo com mais facilidade.",
    recNaming: "Padronize os nomes das URLs usando só hifens ou só sublinhados.",
    recSections:
      "Organize o conteúdo em seções lógicas (por exemplo, Primeiros passos, Guias, Referência da API, Perguntas frequentes).",
    recMaxDepth: (depth) =>
      `Algumas páginas estão a ${depth} níveis de profundidade. Vale reestruturar para reduzir o aninhamento máximo.`,
  },
  llmInstruction: (textFields, keepEnglish) =>
    [
      "",
      "",
      "Output language: write every human-readable value in Brazilian Portuguese (pt-BR), whatever the language of the documentation" +
        (textFields.length ? ` — that is: ${textFields.join(", ")}` : "") +
        ". Translate any topic names listed above into Brazilian Portuguese when you use them.",
      `Keep the JSON keys${keepEnglish.length ? ` and these enum values (${keepEnglish.join(", ")})` : ""} exactly as specified, in English. Document titles you quote stay exactly as written.`,
    ].join("\n"),
};

const COPY: Record<AuditLanguage, DocsAuditCopy> = { en, pt };

export function docsAuditCopy(language: AuditLanguage = "en"): DocsAuditCopy {
  return COPY[language] ?? en;
}
