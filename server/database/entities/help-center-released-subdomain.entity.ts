import { Column, Entity, Index } from "typeorm";
import { BaseEntity } from "@server/entities/base.entity";

/**
 * A help center address that was given up: its help center took another one,
 * or was deleted (with its organization, for instance). For a while only the
 * organization that had it can take it again, so links to the old address
 * cannot be pointed at someone else's site the moment it is released (see
 * HelpCenterService.checkSubdomain).
 *
 * Rows are written and removed by the `help_centers_track_subdomain` trigger
 * on `help_centers`, so every way an address is released is covered, cascades
 * included. Nothing in the application inserts here.
 */
@Entity("help_center_released_subdomains")
@Index("uq_help_center_released_subdomains_subdomain", ["subdomain"], { unique: true })
export class HelpCenterReleasedSubdomain extends BaseEntity {
  @Column({ type: "varchar", length: 63 })
  subdomain!: string;

  /**
   * The organization that had the address. Not a foreign key: the row has to
   * outlive the organization.
   */
  @Column({ type: "uuid" })
  organizationId!: string;

  @Column({ type: "timestamptz", default: () => "now()" })
  releasedAt!: Date;
}
