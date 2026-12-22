import { Entity, Column, Index, ManyToOne, JoinColumn } from "typeorm";
import { OrganizationScopedEntity } from "../../entities/base.entity";
import { Organization } from "../../entities/organization.entity";
import { User } from "../../entities/user.entity";
import { McpOAuthClient } from "./mcp-oauth-client.entity";

/**
 * One connection: a person letting one client act for them in one
 * organization. Holds the hashes of the current access and refresh tokens; the
 * tokens themselves are never stored. Each refresh replaces both.
 */
@Entity("mcp_oauth_grants")
@Index("idx_mcp_oauth_grants_user_org", ["userId", "organizationId"])
@Index("uq_mcp_oauth_grants_access_token_hash", ["accessTokenHash"], { unique: true })
@Index("uq_mcp_oauth_grants_refresh_token_hash", ["refreshTokenHash"], { unique: true })
@Index("idx_mcp_oauth_grants_previous_refresh_token_hash", ["previousRefreshTokenHash"])
export class McpOAuthGrant extends OrganizationScopedEntity {
  @ManyToOne(() => Organization, { onDelete: "CASCADE" })
  @JoinColumn({ foreignKeyConstraintName: "fk_mcp_oauth_grants_organization" })
  organization?: Organization;

  @Column({ type: "uuid" })
  userId!: string;

  @ManyToOne(() => User, { onDelete: "CASCADE" })
  @JoinColumn({ foreignKeyConstraintName: "fk_mcp_oauth_grants_user" })
  user?: User;

  @Column({ type: "uuid" })
  clientId!: string;

  @ManyToOne(() => McpOAuthClient, { onDelete: "CASCADE" })
  @JoinColumn({ foreignKeyConstraintName: "fk_mcp_oauth_grants_client" })
  client?: McpOAuthClient;

  @Column({ type: "jsonb" })
  scopes!: string[];

  @Column({ type: "text", nullable: true })
  resource?: string | null;

  /** Carried from the approving session so SSO rules keep applying. */
  @Column({ type: "uuid", nullable: true })
  ssoOrganizationId?: string | null;

  /** users.token_version at approval; a password change ends the connection. */
  @Column({ type: "integer", default: 0 })
  tokenVersion!: number;

  @Column({ type: "varchar", length: 64 })
  accessTokenHash!: string;

  @Column({ type: "timestamptz" })
  accessExpiresAt!: Date;

  @Column({ type: "varchar", length: 64 })
  refreshTokenHash!: string;

  /** The refresh token replaced last; seeing it again means it leaked. */
  @Column({ type: "varchar", length: 64, nullable: true })
  previousRefreshTokenHash?: string | null;

  @Column({ type: "timestamptz" })
  refreshExpiresAt!: Date;

  @Column({ type: "timestamptz", nullable: true })
  lastUsedAt?: Date | null;

  @Column({ type: "timestamptz", nullable: true })
  revokedAt?: Date | null;
}
