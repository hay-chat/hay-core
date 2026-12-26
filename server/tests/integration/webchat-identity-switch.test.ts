import "reflect-metadata";
import { describe, it, expect, beforeAll, afterAll } from "@jest/globals";
import { AppDataSource } from "../../database/data-source";
import { Organization } from "../../entities/organization.entity";
import { WebchatSettings } from "../../database/entities/webchat-settings.entity";
import { organizationService } from "../../services/organization.service";
import {
  revealIdentitySecret,
  signCustomerExternalId,
  signExpiringCustomerExternalId,
  verifiedCustomerExternalId,
} from "../../services/webchat/webchat-identity.service";

/**
 * The "require expiring signatures" switch against the real database: it is
 * read with the identity secret, from the organization's settings.
 */
describe("webchat identity: require expiring signatures", () => {
  const orgId = "1de27171-0000-4000-8000-000000000001";

  beforeAll(async () => {
    if (!AppDataSource.isInitialized) await AppDataSource.initialize();
    await AppDataSource.runMigrations();
    const orgRepo = AppDataSource.getRepository(Organization);
    if (!(await orgRepo.findOne({ where: { id: orgId } }))) {
      await orgRepo.save(orgRepo.create({ id: orgId, name: "Identity Org", slug: "identity-org" }));
    }
  });

  afterAll(async () => {
    await AppDataSource.getRepository(WebchatSettings).delete({ organizationId: orgId });
    await AppDataSource.getRepository(Organization).delete({ id: orgId });
  });

  it("accepts both forms by default and only the expiring one once required", async () => {
    const secret = await revealIdentitySecret(orgId);
    const expiresAt = Math.floor(Date.now() / 1000) + 3600;
    const legacy = {
      customerExternalId: "ana@shop.com",
      signature: signCustomerExternalId(secret, "ana@shop.com"),
    };
    const expiring = {
      customerExternalId: "ana@shop.com",
      expiresAt,
      signature: signExpiringCustomerExternalId(secret, "ana@shop.com", expiresAt),
    };

    expect(await verifiedCustomerExternalId(orgId, legacy)).toBe("ana@shop.com");
    expect(await verifiedCustomerExternalId(orgId, expiring)).toBe("ana@shop.com");

    await organizationService.patchSettings(orgId, { webchatRequireExpiringIdentity: true });

    expect(await verifiedCustomerExternalId(orgId, legacy)).toBeNull();
    expect(await verifiedCustomerExternalId(orgId, expiring)).toBe("ana@shop.com");

    await organizationService.patchSettings(orgId, { webchatRequireExpiringIdentity: false });

    expect(await verifiedCustomerExternalId(orgId, legacy)).toBe("ana@shop.com");
  });
});
