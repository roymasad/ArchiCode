import type { ContentInventory } from "./inventory";
import type {
  ArchitectureEvidenceLocation,
  ArchitectureEvidenceModel,
  ArchitectureEvidenceRelationship,
  ArchitectureEvidenceSubject,
  FileDependencyGraph,
  ModuleCluster,
  ModuleGraph,
  ParsedFile,
  RepoScan
} from "./types";

type ExternalCategory = {
  kind: Extract<ArchitectureEvidenceSubject["kind"], "external-system" | "data-store" | "message-broker">;
  category: string;
  title: string;
};

const EXTERNAL_RULES: Array<{ pattern: RegExp; classify: (packageName: string) => ExternalCategory }> = [
  { pattern: /(?:^|[\/_.-])(?:pg|postgres(?:ql)?|mysql2?|mariadb|sqlite3?|better-sqlite3|mongodb|mongoose|redis|ioredis|prisma|sequelize|typeorm|drizzle)(?:$|[\/_.-])/i, classify: (name) => ({ kind: "data-store", category: "datastore", title: `${friendlyPackage(name)} datastore` }) },
  { pattern: /(?:^|[\/_.-])(?:kafka|kafkajs|amqp|amqplib|rabbitmq|nats|sqs|pubsub)(?:$|[\/_.-])/i, classify: (name) => ({ kind: "message-broker", category: "message broker", title: `${friendlyPackage(name)} broker` }) },
  { pattern: /(?:^|[\/_.-])(?:stripe|adyen|braintree|paypal)(?:$|[\/_.-])/i, classify: (name) => ({ kind: "external-system", category: "payments", title: `${friendlyPackage(name)} API` }) },
  { pattern: /(?:^|[\/_.-])(?:auth0|okta|clerk|firebase-auth|firebase_admin)(?:$|[\/_.-])/i, classify: (name) => ({ kind: "external-system", category: "identity", title: `${friendlyPackage(name)} identity service` }) },
  { pattern: /(?:^|[\/_.-])(?:openai|anthropic|cohere|mistral|bedrock)(?:$|[\/_.-])/i, classify: (name) => ({ kind: "external-system", category: "AI", title: `${friendlyPackage(name)} API` }) },
  { pattern: /(?:^|[\/_.-])(?:aws-sdk|@aws-sdk|boto3|google-cloud|@google-cloud|azure)(?:$|[\/_.-])/i, classify: (name) => ({ kind: "external-system", category: "cloud", title: `${friendlyPackage(name)} cloud service` }) },
  { pattern: /(?:^|[\/_.-])(?:datadog|sentry|opentelemetry|newrelic)(?:$|[\/_.-])/i, classify: (name) => ({ kind: "external-system", category: "observability", title: `${friendlyPackage(name)} observability service` }) }
];

function slug(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "subject";
}

function friendlyPackage(value: string): string {
  const known: Array<[RegExp, string]> = [
    [/openai/i, "OpenAI"],
    [/anthropic/i, "Anthropic"],
    [/postgres|(?:^|\/)pg$/i, "PostgreSQL"],
    [/mysql/i, "MySQL"],
    [/sqlite/i, "SQLite"],
    [/mongo/i, "MongoDB"],
    [/redis/i, "Redis"],
    [/prisma/i, "Prisma-managed"],
    [/kafka/i, "Kafka"],
    [/rabbit|amqp/i, "RabbitMQ"],
    [/stripe/i, "Stripe"],
    [/auth0/i, "Auth0"],
    [/sentry/i, "Sentry"],
    [/datadog/i, "Datadog"],
    [/@aws-sdk|aws-sdk|boto3/i, "AWS"],
    [/@google-cloud|google-cloud/i, "Google Cloud"]
  ];
  return known.find(([pattern]) => pattern.test(value))?.[1]
    ?? value.replace(/^@/, "").split(/[\/_.-]+/).filter(Boolean).map((part) => part[0]?.toUpperCase() + part.slice(1)).join(" ");
}

function classifyExternal(packageName: string): ExternalCategory | null {
  const rule = EXTERNAL_RULES.find((candidate) => candidate.pattern.test(packageName));
  return rule?.classify(packageName) ?? null;
}

function externalHostname(value: string): string | null {
  try {
    const hostname = new URL(value).hostname.toLowerCase();
    if (!hostname || hostname === "localhost" || hostname.endsWith(".localhost") || hostname.endsWith(".local") || hostname.endsWith(".internal")) return null;
    if (/^(?:127\.|0\.|10\.|192\.168\.|169\.254\.)/.test(hostname)) return null;
    const private172 = hostname.match(/^172\.(\d{1,3})\./);
    if (private172 && Number(private172[1]) >= 16 && Number(private172[1]) <= 31) return null;
    return hostname;
  } catch {
    return null;
  }
}

function uniqueLocations(locations: ArchitectureEvidenceLocation[]): ArchitectureEvidenceLocation[] {
  return locations.filter((location, index, all) =>
    all.findIndex((candidate) => candidate.path === location.path && candidate.line === location.line && candidate.fact === location.fact) === index
  ).slice(0, 16);
}

function clustersByFile(graph: ModuleGraph): Map<string, ModuleCluster[]> {
  const result = new Map<string, ModuleCluster[]>();
  for (const cluster of graph.clusters) {
    for (const file of cluster.files) {
      result.set(file, [...(result.get(file) ?? []), cluster]);
    }
  }
  for (const clusters of result.values()) clusters.sort((left, right) => left.tier - right.tier || left.id.localeCompare(right.id));
  return result;
}

function upsertSubject(target: Map<string, ArchitectureEvidenceSubject>, subject: ArchitectureEvidenceSubject): void {
  const current = target.get(subject.id);
  if (!current) {
    target.set(subject.id, subject);
    return;
  }
  target.set(subject.id, {
    ...current,
    evidence: uniqueLocations([...current.evidence, ...subject.evidence]),
    relatedClusterIds: [...new Set([...current.relatedClusterIds, ...subject.relatedClusterIds])],
    confidence: Math.max(current.confidence, subject.confidence),
    properties: { ...current.properties, ...subject.properties }
  });
}

function upsertRelationship(target: Map<string, ArchitectureEvidenceRelationship>, relationship: ArchitectureEvidenceRelationship): void {
  const current = target.get(relationship.id);
  if (!current) {
    target.set(relationship.id, relationship);
    return;
  }
  target.set(relationship.id, {
    ...current,
    evidence: uniqueLocations([...current.evidence, ...relationship.evidence]),
    relationKinds: [...new Set([...current.relationKinds, ...relationship.relationKinds])],
    confidence: Math.max(current.confidence, relationship.confidence)
  });
}

function connectClustersToSubject(input: {
  relationships: Map<string, ArchitectureEvidenceRelationship>;
  clusters: ModuleCluster[];
  subjectId: string;
  label: string;
  relationKinds: string[];
  evidence: ArchitectureEvidenceLocation[];
  confidence: number;
  direction?: "to-subject" | "from-subject";
  origin?: ArchitectureEvidenceRelationship["origin"];
}): void {
  for (const cluster of input.clusters) {
    const source = input.direction === "from-subject" ? input.subjectId : cluster.id;
    const target = input.direction === "from-subject" ? cluster.id : input.subjectId;
    upsertRelationship(input.relationships, {
      id: `architecture-relation:${slug(source)}--${slug(target)}`,
      source,
      target,
      label: input.label,
      relationKinds: input.relationKinds,
      evidence: input.evidence,
      confidence: input.confidence,
      origin: input.origin ?? "extracted"
    });
  }
}

/** Build shared, source-cited subjects that are not implementation clusters. */
export function buildObservedArchitectureEvidence(input: {
  graph: ModuleGraph;
  parsed: ParsedFile[];
  fileGraph: FileDependencyGraph;
  inventory?: ContentInventory;
  scan: RepoScan;
}): ArchitectureEvidenceModel {
  const subjects = new Map<string, ArchitectureEvidenceSubject>();
  const relationships = new Map<string, ArchitectureEvidenceRelationship>();
  const ownersByFile = clustersByFile(input.graph);
  const roleByFile = new Map(input.scan.files.map((file) => [file.relPath, file.role ?? "production"]));

  for (const external of input.fileGraph.externalImports ?? []) {
    if (["test", "fixture", "generated", "docs", "tooling"].includes(roleByFile.get(external.file) ?? "production")) continue;
    const classification = classifyExternal(external.packageName);
    if (!classification) continue;
    const subjectId = `architecture:${classification.kind}:${slug(external.packageName)}`;
    const evidence = [{ path: external.file, ...(external.line ? { line: external.line } : {}), fact: external.specifier }];
    const owners = ownersByFile.get(external.file) ?? [];
    upsertSubject(subjects, {
      id: subjectId,
      kind: classification.kind,
      title: classification.title,
      description: `${classification.title} is outside this repository. Source imports ${external.specifier}; deployment, ownership, and live configuration remain outside the code evidence.`,
      evidence,
      relatedClusterIds: owners.map((cluster) => cluster.id),
      confidence: 0.88,
      properties: { Category: classification.category, Package: external.packageName, "Evidence boundary": "SDK/client usage observed; live service topology not verified" }
    });
    connectClustersToSubject({
      relationships,
      clusters: owners,
      subjectId,
      label: `uses ${classification.title} through ${external.packageName}`,
      relationKinds: ["external-sdk", classification.category],
      evidence,
      confidence: 0.88
    });
  }

  const interactions = input.inventory?.interactions ?? [];
  for (const interaction of interactions) {
    const owners = ownersByFile.get(interaction.file) ?? [];
    const evidence = [{ path: interaction.file, ...(interaction.line ? { line: interaction.line } : {}), fact: interaction.target }];
    if (interaction.kind === "http-call" || interaction.kind === "http-url") {
      const hostname = externalHostname(interaction.target);
      if (!hostname) continue;
      const subjectId = `architecture:external-system:${slug(hostname)}`;
      upsertSubject(subjects, {
        id: subjectId,
        kind: "external-system",
        title: hostname,
        description: `${hostname} is an external HTTP boundary observed in source. Its implementation and ownership are outside this repository.`,
        evidence,
        relatedClusterIds: owners.map((cluster) => cluster.id),
        confidence: interaction.confidence ?? 0.95,
        properties: { Category: "HTTP service", Endpoint: interaction.target }
      });
      connectClustersToSubject({
        relationships,
        clusters: owners,
        subjectId,
        label: `${interaction.method ?? "HTTP"} request to ${hostname}`,
        relationKinds: ["http", "external-boundary"],
        evidence,
        confidence: interaction.confidence ?? 0.95
      });
      continue;
    }
    if (interaction.kind === "public-command") {
      const subjectId = `architecture:public-interface:command-${slug(interaction.target)}`;
      upsertSubject(subjects, {
        id: subjectId,
        kind: "public-interface",
        title: `Command: ${interaction.target}`,
        description: `${interaction.target} is a source-observed command-line interface into the system.`,
        evidence,
        relatedClusterIds: owners.map((cluster) => cluster.id),
        confidence: interaction.confidence ?? 0.91,
        properties: { Category: "CLI command" }
      });
      connectClustersToSubject({
        relationships,
        clusters: owners,
        subjectId,
        label: `invokes ${interaction.target}`,
        relationKinds: ["public-interface", "cli-command"],
        evidence,
        confidence: interaction.confidence ?? 0.91,
        direction: "from-subject"
      });
      const actorId = "architecture:actor:cli-operator";
      upsertSubject(subjects, {
        id: actorId,
        kind: "actor",
        title: "CLI Operator",
        description: "A person or automation invoking source-observed command-line interfaces.",
        evidence,
        relatedClusterIds: owners.map((cluster) => cluster.id),
        confidence: 0.75,
        properties: { Category: "actor", "Evidence boundary": "Actor role inferred from an observed CLI command" }
      });
      connectClustersToSubject({
        relationships,
        clusters: owners,
        subjectId: actorId,
        label: "invokes command-line capabilities",
        relationKinds: ["actor", "cli-command"],
        evidence,
        confidence: 0.75,
        direction: "from-subject",
        origin: "inferred"
      });
      continue;
    }
    if (interaction.kind === "data-entity") {
      const subjectId = `architecture:data-entity:${slug(interaction.target)}`;
      upsertSubject(subjects, {
        id: subjectId,
        kind: "data-store",
        title: interaction.target,
        description: `${interaction.target} is a named table, collection, or ORM entity referenced by repository source.`,
        evidence,
        relatedClusterIds: owners.map((cluster) => cluster.id),
        confidence: interaction.confidence ?? 0.9,
        properties: { Category: "data entity" }
      });
      connectClustersToSubject({
        relationships,
        clusters: owners,
        subjectId,
        label: `references ${interaction.target} data`,
        relationKinds: ["data-entity"],
        evidence,
        confidence: interaction.confidence ?? 0.9
      });
      continue;
    }
    if (interaction.kind === "message-publish" || interaction.kind === "message-consume") {
      const subjectId = `architecture:message-channel:${slug(interaction.target)}`;
      upsertSubject(subjects, {
        id: subjectId,
        kind: "message-channel",
        title: interaction.target,
        description: `${interaction.target} is a source-observed message topic, queue, or channel.`,
        evidence,
        relatedClusterIds: owners.map((cluster) => cluster.id),
        confidence: interaction.confidence ?? 0.92,
        properties: { Category: "message channel" }
      });
      connectClustersToSubject({
        relationships,
        clusters: owners,
        subjectId,
        label: interaction.kind === "message-publish" ? `publishes to ${interaction.target}` : `consumes from ${interaction.target}`,
        relationKinds: [interaction.kind],
        evidence,
        confidence: interaction.confidence ?? 0.92,
        direction: interaction.kind === "message-consume" ? "from-subject" : "to-subject"
      });
      continue;
    }
  }

  const routeInteractions = interactions.filter((interaction) => interaction.kind === "http-route");
  const routeFacts = [
    ...(input.inventory?.routes ?? []).map((route) => ({ ...route, confidence: 0.96 })),
    ...routeInteractions.map((interaction) => ({
      file: interaction.file,
      route: interaction.target,
      method: interaction.method,
      line: interaction.line,
      confidence: interaction.confidence ?? 0.96
    }))
  ];
  for (const route of routeFacts) {
    const key = `${route.method ?? "HTTP"} ${route.route}`;
    const subjectId = `architecture:public-interface:route-${slug(key)}`;
    const evidence = [{ path: route.file, ...(route.line ? { line: route.line } : {}), fact: key }];
    const owners = ownersByFile.get(route.file) ?? [];
    upsertSubject(subjects, {
      id: subjectId,
      kind: "public-interface",
      title: key,
      description: `${key} is a source-observed public route into the system.`,
      evidence,
      relatedClusterIds: owners.map((cluster) => cluster.id),
      confidence: route.confidence,
      properties: { Category: "HTTP route" }
    });
    connectClustersToSubject({
      relationships,
      clusters: owners,
      subjectId,
      label: `enters the system through ${key}`,
      relationKinds: ["public-interface", "http-route"],
      evidence,
      confidence: route.confidence,
      direction: "from-subject"
    });
    const actorId = "architecture:actor:api-client";
    upsertSubject(subjects, {
      id: actorId,
      kind: "actor",
      title: "API Client",
      description: "A person, application, or automation invoking source-observed HTTP routes.",
      evidence,
      relatedClusterIds: owners.map((cluster) => cluster.id),
      confidence: 0.75,
      properties: { Category: "actor", "Evidence boundary": "Actor role inferred from an observed public HTTP route" }
    });
    connectClustersToSubject({
      relationships,
      clusters: owners,
      subjectId: actorId,
      label: "invokes public HTTP capabilities",
      relationKinds: ["actor", "http-route"],
      evidence,
      confidence: 0.75,
      direction: "from-subject",
      origin: "inferred"
    });
  }

  const parsedByPath = new Map(input.parsed.map((file) => [file.relPath, file]));
  for (const entrypoint of input.inventory?.entrypoints ?? input.graph.entrypoints) {
    const parsed = parsedByPath.get(entrypoint);
    const symbols = parsed?.symbols.slice(0, 8) ?? [];
    const subjectId = `architecture:runtime-entrypoint:${slug(entrypoint)}`;
    const evidence = [{ path: entrypoint, fact: symbols.length ? `public symbols: ${symbols.join(", ")}` : "detected entrypoint" }];
    const owners = ownersByFile.get(entrypoint) ?? [];
    upsertSubject(subjects, {
      id: subjectId,
      kind: "runtime-entrypoint",
      title: `Entrypoint: ${entrypoint.split("/").pop() ?? entrypoint}`,
      description: `${entrypoint} starts or exposes a runtime boundary${symbols.length ? ` through ${symbols.join(", ")}` : ""}.`,
      evidence,
      relatedClusterIds: owners.map((cluster) => cluster.id),
      confidence: 0.98,
      properties: { Category: "runtime entrypoint", Path: entrypoint }
    });
    connectClustersToSubject({
      relationships,
      clusters: owners,
      subjectId,
      label: "starts execution in",
      relationKinds: ["entrypoint"],
      evidence,
      confidence: 0.98,
      direction: "from-subject"
    });
  }

  const subjectPriority: Record<ArchitectureEvidenceSubject["kind"], number> = {
    "runtime-entrypoint": 100,
    "external-system": 95,
    "data-store": 95,
    "message-broker": 92,
    "public-interface": 90,
    "message-channel": 85,
    actor: 75,
    "architecture-finding": 70
  };
  const retainedSubjects = [...subjects.values()]
    .sort((left, right) => subjectPriority[right.kind] - subjectPriority[left.kind] || right.confidence - left.confidence || left.id.localeCompare(right.id))
    .slice(0, 80);
  const retainedSubjectIds = new Set(retainedSubjects.map((subject) => subject.id));
  const retainedRelationships = [...relationships.values()]
    .filter((relationship) =>
      (!relationship.source.startsWith("architecture:") || retainedSubjectIds.has(relationship.source))
      && (!relationship.target.startsWith("architecture:") || retainedSubjectIds.has(relationship.target))
    )
    .sort((left, right) => right.confidence - left.confidence || left.id.localeCompare(right.id))
    .slice(0, 240);
  return { subjects: retainedSubjects, relationships: retainedRelationships };
}

/** Add actionable topology findings after dependency metrics are available. */
export function withArchitectureFindings(graph: ModuleGraph): ModuleGraph {
  const existing = graph.architectureEvidence ?? { subjects: [], relationships: [] };
  // Findings may be recomputed after provider-authored title refinement. Remove the
  // earlier derived copies first so their pre-refinement titles cannot win an upsert.
  const subjects = new Map(existing.subjects
    .filter((subject) => subject.kind !== "architecture-finding")
    .map((subject) => [subject.id, subject]));
  const relationships = new Map(existing.relationships
    .filter((relationship) => !relationship.relationKinds.includes("architecture-finding"))
    .map((relationship) => [relationship.id, relationship]));
  const byId = new Map(graph.clusters.map((cluster) => [cluster.id, cluster]));

  for (const component of graph.insights?.stronglyConnectedComponents ?? []) {
    const members = component.flatMap((id) => byId.get(id) ? [byId.get(id) as ModuleCluster] : []);
    if (members.length < 2) continue;
    if (Math.min(...members.map((member) => member.tier)) > 2) continue;
    const internalEdges = graph.edges.filter((edge) => component.includes(edge.source) && component.includes(edge.target));
    const evidence = uniqueLocations(internalEdges.flatMap((edge) => (edge.evidence ?? []).map((item) => ({
      path: item.from,
      ...(item.line ? { line: item.line } : {}),
      fact: item.specifier
    }))));
    const id = `architecture:finding:cycle-${slug(component.join("-"))}`;
    upsertSubject(subjects, {
      id,
      kind: "architecture-finding",
      title: `Dependency cycle: ${members.map((member) => member.title).join(" ↔ ")}`,
      description: `${members.length} implementation areas form a static dependency cycle across ${internalEdges.reduce((sum, edge) => sum + (edge.occurrences ?? edge.importCount), 0)} observed references. Changes can propagate around the cycle.`,
      evidence,
      relatedClusterIds: component,
      confidence: 1,
      properties: { Finding: "dependency cycle", Members: members.map((member) => member.title).join(", "), Severity: members.length >= 4 ? "high" : "medium" }
    });
    connectClustersToSubject({
      relationships,
      clusters: members,
      subjectId: id,
      label: "participates in this cycle",
      relationKinds: ["architecture-finding", "dependency-cycle"],
      evidence,
      confidence: 1,
      direction: "from-subject",
      origin: "resolved"
    });
  }

  for (const cluster of graph.clusters.filter((candidate) => (candidate.metrics?.centrality ?? 0) >= 0.6).slice(0, 8)) {
    const evidence = uniqueLocations(graph.edges
      .filter((edge) => edge.source === cluster.id || edge.target === cluster.id)
      .flatMap((edge) => (edge.evidence ?? []).map((item) => ({ path: item.from, ...(item.line ? { line: item.line } : {}), fact: item.specifier }))));
    const id = `architecture:finding:coupling-${slug(cluster.id)}`;
    upsertSubject(subjects, {
      id,
      kind: "architecture-finding",
      title: `High-coupling hotspot: ${cluster.title}`,
      description: `${cluster.title} has ${cluster.metrics?.incoming ?? 0} incoming and ${cluster.metrics?.outgoing ?? 0} outgoing architecture relationships, giving it centrality ${(cluster.metrics?.centrality ?? 0).toFixed(2)}. This is a change-impact hotspot, not automatically a defect.`,
      evidence,
      relatedClusterIds: [cluster.id],
      confidence: 1,
      properties: { Finding: "high coupling", "Incoming relationships": String(cluster.metrics?.incoming ?? 0), "Outgoing relationships": String(cluster.metrics?.outgoing ?? 0), Centrality: (cluster.metrics?.centrality ?? 0).toFixed(2) }
    });
    connectClustersToSubject({
      relationships,
      clusters: [cluster],
      subjectId: id,
      label: "identifies change concentration in",
      relationKinds: ["architecture-finding", "high-coupling"],
      evidence,
      confidence: 1,
      direction: "from-subject",
      origin: "resolved"
    });
  }

  return {
    ...graph,
    architectureEvidence: {
      subjects: [...subjects.values()],
      relationships: [...relationships.values()]
    }
  };
}
