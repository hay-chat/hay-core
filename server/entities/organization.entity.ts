import { Entity, Column, Index, OneToMany, JoinColumn, OneToOne } from "typeorm";
import { BaseEntity } from "./base.entity";
import { User } from "./user.entity";
import { UserOrganization } from "./user-organization.entity";
import { Document } from "./document.entity";
import { ApiKey } from "./apikey.entity";
import { Job } from "./job.entity";
import { Upload } from "./upload.entity";
import { type LanguageCode, DEFAULT_LANGUAGE } from "../types/language.types";
import type { TiptapDoc } from "../types/tiptap.types";
import type { HandoffTicketConfig } from "../types/handoff-ticket.types";
import type { FirstTouchAttribution } from "../types/attribution.types";
import {
  DateFormat,
  TimeFormat,
  Timezone,
  DEFAULT_DATE_FORMAT,
  DEFAULT_TIME_FORMAT,
  DEFAULT_TIMEZONE,
  type OrganizationSettings,
} from "../types/organization-settings.types";
import type {
  AccessNotice,
  AgentPauseReason,
  SuspensionReason,
} from "../types/organization-access.types";

@Entity("organizations")
@Index("idx_organizations_slug", ["slug"])
@Index("idx_organizations_is_active", ["isActive"])
export class Organization extends BaseEntity {
  @Column({ type: "varchar", length: 255 })
  name!: string;

  @Column({ type: "varchar", length: 255, unique: true })
  slug!: string;

  @Column({ type: "varchar", length: 500, nullable: true })
  description?: string;

  @Column({ type: "text", nullable: true })
  about?: string;

  @Column({ type: "boolean", default: true })
  isActive!: boolean;

  // Access state driven by an external operator through internal.organizations.*
  // (see types/organization-access.types.ts). Distinct from isActive, which
  // hard-disables the org and hides it from listings.
  @Column({ type: "timestamptz", nullable: true })
  suspendedAt?: Date | null;

  @Column({ type: "varchar", length: 50, nullable: true })
  suspensionReason?: SuspensionReason | null;

  @Column({ type: "varchar", length: 2048, nullable: true })
  suspensionRedirectUrl?: string | null;

  // AI paused by the operator (e.g. usage allowance used up): no automatic
  // replies, conversations wait in Needs Attention, dashboard stays usable.
  @Column({ type: "timestamptz", nullable: true })
  agentPausedAt?: Date | null;

  @Column({ type: "varchar", length: 50, nullable: true })
  agentPauseReason?: AgentPauseReason | null;

  @Column({ type: "jsonb", nullable: true })
  accessNotice?: AccessNotice | null;

  // The operator's current billing period (internal.organizations.setBillingPeriod).
  // The usage page and the exclusion allowance follow it; null = UTC calendar months.
  @Column({ type: "timestamptz", nullable: true })
  billingPeriodStart?: Date | null;

  /** Exclusive. */
  @Column({ type: "timestamptz", nullable: true })
  billingPeriodEnd?: Date | null;

  // AI paused by the owner ("Pause AI everywhere", D11-9). Same effect as
  // agentPausedAt, but owned by the team: the operator's sync never clears it.
  @Column({ type: "timestamptz", nullable: true })
  aiPausedAt?: Date | null;

  @Column({ type: "uuid", nullable: true })
  aiPausedByUserId?: string | null;

  @Column({ type: "varchar", length: 255, nullable: true })
  website?: string | null;

  /**
   * The campaign the signup came from (utm_* and, with marketing consent, ad click IDs).
   * Set once at account creation by the operator's onboarding service; never overwritten.
   */
  @Column({ type: "jsonb", nullable: true })
  firstTouchAttribution?: FirstTouchAttribution | null;

  /**
   * When the workspace first did real work for a shopper: the first approved action or
   * billable resolution outside test conversations (services/trial-activation.service.ts).
   */
  @Column({ type: "timestamptz", nullable: true })
  trialActivatedAt?: Date | null;

  // Logo upload relationship
  @OneToOne(() => Upload, { nullable: true, eager: true, onDelete: "SET NULL" })
  @JoinColumn({ name: "logo_upload_id" })
  logoUpload?: Upload;

  @Column({ type: "uuid", nullable: true })
  logoUploadId?: string;

  @Column({ type: "jsonb", nullable: true })
  settings?: OrganizationSettings;

  @Column({ type: "jsonb", nullable: true })
  limits?: {
    maxUsers?: number;
    maxDocuments?: number;
    maxApiKeys?: number;
    maxJobs?: number;
    maxStorageGb?: number;
    /** Simulated conversations per month (D7-7); see config/simulation-caps.ts. */
    maxSimulationsPerMonth?: number;
    /** Resolutions the plan includes per billing period, from the operator. */
    includedResolutions?: number;
  };

  @Column({ type: "varchar", length: 255, nullable: true })
  contactEmail?: string;

  @Column({ type: "varchar", length: 10, default: DEFAULT_LANGUAGE })
  defaultLanguage!: LanguageCode;

  @Column({
    type: "enum",
    enum: DateFormat,
    default: DEFAULT_DATE_FORMAT,
  })
  dateFormat!: DateFormat;

  @Column({
    type: "enum",
    enum: TimeFormat,
    default: DEFAULT_TIME_FORMAT,
  })
  timeFormat!: TimeFormat;

  @Column({
    type: "enum",
    enum: Timezone,
    default: DEFAULT_TIMEZONE,
  })
  timezone!: Timezone;

  // The organization's AI assistant (one per organization). Its name is
  // separate from the organization name; null falls back to the org name.
  // Its reply language is defaultLanguage; approval is settings.testModeDefault.
  @Column({ type: "varchar", length: 255, nullable: true })
  assistantName?: string | null;

  @Column({ type: "text", nullable: true })
  assistantDescription?: string | null;

  @OneToOne(() => Upload, { nullable: true, eager: true, onDelete: "SET NULL" })
  @JoinColumn({ name: "assistant_avatar_upload_id" })
  assistantAvatarUpload?: Upload | null;

  @Column({ type: "uuid", nullable: true })
  assistantAvatarUploadId?: string | null;

  /** Public URL for {@link assistantAvatarUpload}, derived on read (not a column). */
  assistantAvatarUrl?: string | null;

  @Column({ type: "jsonb", nullable: true })
  assistantInstructions?: TiptapDoc | null;

  @Column({ type: "text", nullable: true })
  assistantTone?: string | null;

  @Column({ type: "text", nullable: true })
  assistantAvoid?: string | null;

  @Column({ type: "text", nullable: true })
  initialGreeting?: string | null;

  @Column({ type: "jsonb", nullable: true })
  humanHandoffAvailableInstructions?: TiptapDoc | null;

  @Column({ type: "jsonb", nullable: true })
  humanHandoffUnavailableInstructions?: TiptapDoc | null;

  /** When set, a hand-off nobody can take raises a helpdesk ticket instead of following the instructions above. */
  @Column({ type: "jsonb", nullable: true })
  humanHandoffUnavailableTicket?: HandoffTicketConfig | null;

  // Relationships

  @OneToMany(() => User, (user) => user.organization)
  users!: User[];

  // Many-to-many relationship with users (new multi-org support)
  @OneToMany(() => UserOrganization, (userOrg) => userOrg.organization)
  userOrganizations!: UserOrganization[];

  @OneToMany(() => Document, (document) => document.organization)
  documents!: Document[];

  @OneToMany(() => ApiKey, (apiKey) => apiKey.organization)
  apiKeys!: ApiKey[];

  @OneToMany(() => Job, (job) => job.organization)
  jobs!: Job[];

  // Helper methods
  canAddUser(currentUserCount: number): boolean {
    if (!this.limits?.maxUsers) return true;
    return currentUserCount < this.limits.maxUsers;
  }

  canAddDocument(currentDocumentCount: number): boolean {
    if (!this.limits?.maxDocuments) return true;
    return currentDocumentCount < this.limits.maxDocuments;
  }

  canAddApiKey(currentApiKeyCount: number): boolean {
    if (!this.limits?.maxApiKeys) return true;
    return currentApiKeyCount < this.limits.maxApiKeys;
  }

  hasOnlineUsers(): boolean {
    if (!this.users || this.users.length === 0) return false;
    return this.users.some((user) => user.isOnline());
  }

  toJSON() {
    const {
      users: _users,
      userOrganizations: _userOrganizations,
      documents: _documents,
      apiKeys: _apiKeys,
      jobs: _jobs,
      ...organizationData
    } = this;

    const chat = organizationData.settings?.llm?.chat;
    if (!chat?.apiKeyEncrypted) return organizationData;

    // New objects throughout: the LLM provider reads the key from the live entity
    const { apiKeyEncrypted: _apiKeyEncrypted, ...publicChat } = chat;
    return {
      ...organizationData,
      settings: {
        ...organizationData.settings,
        llm: { ...organizationData.settings?.llm, chat: { ...publicChat, hasApiKey: true } },
      },
    };
  }
}
