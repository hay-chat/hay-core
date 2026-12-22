import { Entity, Column, Index, ManyToOne, JoinColumn } from "typeorm";
import { BaseEntity } from "../../entities/base.entity";
import { McpOAuthClient } from "./mcp-oauth-client.entity";

/**
 * One trip through the authorization endpoint: first a request waiting for the
 * person to approve it in the dashboard, then (once approved) the single-use
 * authorization code the client exchanges for tokens. Short-lived; expired rows
 * are removed when new requests arrive.
 */
@Entity("mcp_oauth_authorizations")
@Index("uq_mcp_oauth_authorizations_request_hash", ["requestHash"], { unique: true })
@Index("uq_mcp_oauth_authorizations_code_hash", ["codeHash"], {
  unique: true,
  where: '"code_hash" IS NOT NULL',
})
@Index("idx_mcp_oauth_authorizations_expires_at", ["expiresAt"])
export class McpOAuthAuthorization extends BaseEntity {
  /** sha256 of the token the consent page presents. */
  @Column({ type: "varchar", length: 64 })
  requestHash!: string;

  @Column({ type: "uuid" })
  clientId!: string;

  @ManyToOne(() => McpOAuthClient, { onDelete: "CASCADE" })
  @JoinColumn({ foreignKeyConstraintName: "fk_mcp_oauth_authorizations_client" })
  client?: McpOAuthClient;

  @Column({ type: "text" })
  redirectUri!: string;

  @Column({ type: "text", nullable: true })
  state?: string | null;

  @Column({ type: "varchar", length: 128 })
  codeChallenge!: string;

  /** Requested by the client; replaced by what the person granted on approval. */
  @Column({ type: "jsonb" })
  scopes!: string[];

  @Column({ type: "text", nullable: true })
  resource?: string | null;

  /** End of the consent window, then (after approval) of the code. */
  @Column({ type: "timestamptz" })
  expiresAt!: Date;

  @Column({ type: "uuid", nullable: true })
  userId?: string | null;

  @Column({ type: "uuid", nullable: true })
  organizationId?: string | null;

  /** Set when the approving session came from single sign-on. */
  @Column({ type: "uuid", nullable: true })
  ssoOrganizationId?: string | null;

  @Column({ type: "varchar", length: 64, nullable: true })
  codeHash?: string | null;

  @Column({ type: "timestamptz", nullable: true })
  consumedAt?: Date | null;
}
