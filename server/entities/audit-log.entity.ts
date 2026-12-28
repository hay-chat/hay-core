import {
  Entity,
  Column,
  Index,
  ManyToOne,
  JoinColumn,
  PrimaryGeneratedColumn,
  CreateDateColumn,
  UpdateDateColumn,
  BaseEntity as TypeOrmBaseEntity,
} from "typeorm";
import { User } from "./user.entity";
import { Organization } from "./organization.entity";

export type AuditAction =
  | "profile.update"
  | "email.change"
  | "password.change"
  | "internal.call"
  | "password.reset.request"
  | "password.reset"
  | "user.login"
  | "sso.login"
  | "sso.login_failed"
  | "sso.config.update"
  | "sso.config.delete"
  | "sso.domain.add"
  | "sso.domain.verify"
  | "sso.domain.remove"
  | "sso.enforcement.change"
  | "help_center.create"
  | "help_center.publish"
  | "help_center.unpublish"
  | "help_center.domain.set"
  | "help_center.domain.verify"
  | "help_center.domain.remove"
  | "scim.token.create"
  | "scim.token.revoke"
  | "scim.auth_failed"
  | "scim.user.create"
  | "scim.user.update"
  | "scim.user.deactivate"
  | "scim.user.reactivate"
  | "scim.user.delete"
  | "scim.group.create"
  | "scim.group.update"
  | "scim.group.delete"
  | "scim.role.change"
  | "user.logout"
  | "user.session_revoke"
  | "user.session_revoke_others"
  | "user.register"
  | "mfa.enable"
  | "mfa.disable"
  | "mfa.verify"
  | "mfa.recovery_code_used"
  | "mfa.recovery_codes_regenerate"
  | "webauthn.add"
  | "webauthn.remove"
  | "webauthn.verify"
  | "webauthn.counter_regression"
  | "apikey.create"
  | "apikey.revoke"
  | "apikey.update"
  | "mcp.connection.create"
  | "mcp.connection.revoke"
  | "assistant.update"
  | "audit_log.export"
  | "message_feedback.export"
  | "security.setting.change"
  | "privacy.export.request"
  | "privacy.export.confirm"
  | "privacy.export.download"
  | "privacy.deletion.request"
  | "privacy.deletion.confirm"
  | "privacy.deletion.complete"
  | "organization.create"
  | "organization.delete"
  | "organization.switch"
  | "organization.invitation.send"
  | "organization.invitation.accept"
  | "organization.invitation.decline"
  | "organization.invitation.cancel"
  | "organization.invitation.resend"
  | "organization.member.role_change"
  | "organization.member.remove"
  | "organization.access_state_changed"
  | "organization.ai_paused"
  | "organization.ai_resumed"
  | "organization.export.request"
  | "organization.export.download"
  | "playbook.create"
  | "playbook.update"
  | "playbook.delete"
  | "playbook.publish"
  | "document.create"
  | "document.update"
  | "document.delete"
  | "product.create"
  | "product.update"
  | "product.delete"
  | "product.sync"
  | "product.prune"
  | "permission.denied"
  | "retention.cleanup"
  | "retention.customers"
  | "billing.resolution.exclude"
  | "billing.resolution.exclusion_review_requested"
  | "billing.resolution.exclusion_approved"
  | "billing.resolution.exclusion_denied"
  | "plugin.enable"
  | "plugin.disable"
  | "plugin.configure"
  | "plugin.credentials.update"
  | "plugin.credential.issue"
  | "plugin.upload"
  | "plugin.update"
  | "plugin.delete"
  | "plugin.git_install"
  | "plugin.git_sync"
  | "plugin.oauth.callback_refused"
  | "git_connection.connect"
  | "git_connection.remove"
  | "customer.delete"
  | "customer.merge"
  | "conversation.delete"
  | "conversation.legal_hold"
  | "conversation.export"
  | "conversation.spam.marked"
  | "conversation.spam.cleared"
  | "dispute_evidence.export"
  | "dispute_evidence.push";

export type AuditActorType = "user" | "apikey" | "plugin" | "system";

@Entity("audit_logs")
@Index("idx_audit_logs_user", ["userId"])
@Index("idx_audit_logs_organization", ["organizationId"])
@Index("idx_audit_logs_original_organization", ["originalOrganizationId"])
@Index("idx_audit_logs_action", ["action"])
@Index("idx_audit_logs_api_key", ["apiKeyId"])
@Index("uq_audit_logs_chain", ["chainKey", "chainSeq"], { unique: true })
@Index("idx_audit_logs_created_at", ["createdAt"])
export class AuditLog extends TypeOrmBaseEntity {
  @PrimaryGeneratedColumn("uuid")
  id!: string;

  @CreateDateColumn({ type: "timestamptz" })
  createdAt!: Date;

  @UpdateDateColumn({ type: "timestamptz" })
  updatedAt!: Date;

  @Column({ type: "uuid", nullable: true })
  userId?: string;

  @Column({ type: "uuid", nullable: true })
  organizationId?: string;

  /**
   * Organization the row was written for. Plain column (no FK) filled by a DB
   * trigger on insert, so the row stays attributable after the organization
   * is deleted and `organizationId` is set to NULL. Never selected, inserted
   * or updated by TypeORM, so code stays compatible before the migration runs.
   */
  @Column({ type: "uuid", nullable: true, select: false, insert: false, update: false })
  originalOrganizationId?: string;

  /**
   * Who performed the event, and the API key when that was a token. Filled by a
   * DB trigger on insert from `metadata.actorType` / `metadata.apiKeyId` (or
   * from `user_id`). Like `originalOrganizationId`, never touched by TypeORM, so
   * code stays compatible before the migration runs. NULL on older rows.
   */
  @Column({
    type: "varchar",
    length: 20,
    nullable: true,
    select: false,
    insert: false,
    update: false,
  })
  actorType?: AuditActorType;

  @Column({ type: "uuid", nullable: true, select: false, insert: false, update: false })
  apiKeyId?: string;

  /** Hash chain position, assigned by a DB trigger on insert. NULL on older rows. */
  @Column({ type: "uuid", nullable: true, select: false, insert: false, update: false })
  chainKey?: string;

  @Column({ type: "bigint", nullable: true, select: false, insert: false, update: false })
  chainSeq?: string;

  @Column({
    type: "varchar",
    length: 64,
    nullable: true,
    select: false,
    insert: false,
    update: false,
  })
  prevHash?: string;

  @Column({
    type: "varchar",
    length: 64,
    nullable: true,
    select: false,
    insert: false,
    update: false,
  })
  hash?: string;

  @Column({ type: "varchar", length: 100 })
  action!: AuditAction;

  @Column({ type: "varchar", length: 100, nullable: true })
  resource?: string;

  @Column({ type: "jsonb", nullable: true })
  changes?: Record<string, unknown>;

  @Column({ type: "jsonb", nullable: true })
  metadata?: Record<string, unknown>;

  @Column({ type: "varchar", length: 45, nullable: true })
  ipAddress?: string;

  @Column({ type: "varchar", length: 500, nullable: true })
  userAgent?: string;

  @Column({ type: "varchar", length: 100, nullable: true })
  status?: "success" | "failure" | "warning";

  @Column({ type: "text", nullable: true })
  errorMessage?: string;

  // Relationships
  @ManyToOne(() => User, { nullable: true, onDelete: "SET NULL" })
  @JoinColumn()
  user?: User;

  @ManyToOne(() => Organization, { nullable: true, onDelete: "SET NULL" })
  @JoinColumn()
  organization?: Organization;

  // Helper method to create log entry
  static createLog(data: {
    userId?: string;
    organizationId?: string;
    action: AuditAction;
    resource?: string;
    changes?: Record<string, unknown>;
    metadata?: Record<string, unknown>;
    ipAddress?: string;
    userAgent?: string;
    status?: "success" | "failure" | "warning";
    errorMessage?: string;
  }): AuditLog {
    const log = new AuditLog();
    Object.assign(log, data);
    return log;
  }
}
