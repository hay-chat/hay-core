import { Entity, Column } from "typeorm";
import { BaseEntity } from "../../entities/base.entity";

/** What a client sent when it registered (RFC 7591), without any secret. */
export interface McpOAuthClientRegistration {
  redirect_uris: string[];
  client_name?: string;
  client_uri?: string;
  logo_uri?: string;
  grant_types?: string[];
  response_types?: string[];
  scope?: string;
  [key: string]: unknown;
}

/**
 * An application (Claude, an IDE, ...) that registered itself to connect to the
 * MCP server. Its id is the OAuth `client_id`. Clients are public: they hold no
 * secret and prove themselves with PKCE. Not tied to an organization; a grant
 * links a client to the person and organization that approved it.
 */
@Entity("mcp_oauth_clients")
export class McpOAuthClient extends BaseEntity {
  @Column({ type: "varchar", length: 255, nullable: true })
  clientName?: string | null;

  @Column({ type: "jsonb" })
  redirectUris!: string[];

  @Column({ type: "jsonb" })
  registration!: McpOAuthClientRegistration;
}
