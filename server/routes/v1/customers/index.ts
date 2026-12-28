import { t, scopedProcedure } from "@server/trpc";
import { z } from "zod";
import { CustomerService } from "../../../services/customer.service";
import { TRPCError } from "@trpc/server";
import { createListProcedure } from "@server/trpc/procedures/list";
import { CustomerRepository } from "@server/repositories/customer.repository";
import { RESOURCES, ACTIONS } from "@server/types/scopes";
import {
  boundedJsonRecord,
  fitsInBytes,
  publicContextRecord,
} from "@server/lib/validation/json-record";
import { serverToServerProcedure } from "@server/trpc/middleware/auth";
import { identifierSchema, selectSchema } from "@server/types/list-input";
import { createLogger } from "@server/lib/logger";
import { auditLogService } from "@server/services/audit-log.service";

const logger = createLogger("customers");
const customerService = new CustomerService();
const customerRepository = new CustomerRepository();

const CUSTOMER_NOTES_MAX_LENGTH = 10_000;
const CUSTOMER_EXTERNAL_METADATA_MAX_BYTES = 16_384;

const createCustomerSchema = z.object({
  external_id: z.string().min(1).max(255).nullish(),
  email: z.string().email().max(255).nullish(),
  phone: z.string().max(50).nullish(),
  name: z.string().max(255).nullish(),
  notes: z.string().max(CUSTOMER_NOTES_MAX_LENGTH).nullish(),
  external_metadata: boundedJsonRecord(CUSTOMER_EXTERNAL_METADATA_MAX_BYTES).nullish(),
});

const updateCustomerSchema = z.object({
  external_id: z.string().min(1).max(255).nullish(),
  email: z.string().email().max(255).nullish(),
  phone: z.string().max(50).nullish(),
  name: z.string().max(255).nullish(),
  notes: z.string().max(CUSTOMER_NOTES_MAX_LENGTH).nullish(),
  external_metadata: boundedJsonRecord(CUSTOMER_EXTERNAL_METADATA_MAX_BYTES).nullish(),
});

const mergeCustomersSchema = z.object({
  sourceCustomerId: z.string().uuid(),
  targetCustomerId: z.string().uuid(),
});

const customerListInputSchema = z.object({
  pagination: z
    .object({
      page: z.number().min(1).default(1),
      limit: z.number().min(1).max(100).default(20),
    })
    .default({ page: 1, limit: 20 }),
  filters: z
    .object({
      email: z.string().optional(),
      externalId: z.string().optional(),
      hasConversations: z.boolean().optional(),
    })
    .optional(),
  search: z
    .object({
      query: z.string().max(500).optional(),
      searchFields: z.array(identifierSchema).max(20).optional(),
    })
    .optional(),
  sorting: z
    .object({
      orderBy: identifierSchema.optional(),
      orderDirection: z.enum(["asc", "desc"]).default("desc"),
    })
    .default({ orderDirection: "desc" }),
  dateRange: z
    .object({
      from: z.string().datetime().optional(),
      to: z.string().datetime().optional(),
    })
    .optional(),
  select: selectSchema,
});

export const customersRouter = t.router({
  list: createListProcedure(RESOURCES.CUSTOMERS, customerListInputSchema, customerRepository),

  get: scopedProcedure(RESOURCES.CUSTOMERS, ACTIONS.READ)
    .input(z.object({ id: z.string().uuid() }))
    .query(async ({ ctx, input }) => {
      const customer = await customerService.getCustomer(input.id, ctx.organizationId!);

      if (!customer) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Customer not found",
        });
      }

      return customer;
    }),

  getByExternalId: scopedProcedure(RESOURCES.CUSTOMERS, ACTIONS.READ)
    .input(z.object({ externalId: z.string() }))
    .query(async ({ ctx, input }) => {
      const customer = await customerService.getCustomerByExternalId(
        input.externalId,
        ctx.organizationId!,
      );

      if (!customer) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Customer not found",
        });
      }

      return customer;
    }),

  getByEmail: scopedProcedure(RESOURCES.CUSTOMERS, ACTIONS.READ)
    .input(z.object({ email: z.string().email() }))
    .query(async ({ ctx, input }) => {
      const customer = await customerService.getCustomerByEmail(input.email, ctx.organizationId!);

      if (!customer) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Customer not found",
        });
      }

      return customer;
    }),

  create: scopedProcedure(RESOURCES.CUSTOMERS, ACTIONS.CREATE)
    .input(createCustomerSchema)
    .mutation(async ({ ctx, input }) => {
      try {
        const customer = await customerService.createCustomer(ctx.organizationId!, {
          external_id: input.external_id || null,
          email: input.email || null,
          phone: input.phone || null,
          name: input.name || null,
          notes: input.notes || null,
          external_metadata: input.external_metadata || null,
        });
        return customer;
      } catch (error) {
        logger.warn({ err: error }, "Customer create failed");
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Failed to create customer. Check that the external ID is not already in use.",
        });
      }
    }),

  createAnonymous: scopedProcedure(RESOURCES.CUSTOMERS, ACTIONS.CREATE).mutation(
    async ({ ctx }) => {
      const customer = await customerService.createAnonymousCustomer(ctx.organizationId!);
      return customer;
    },
  ),

  findOrCreate: scopedProcedure(RESOURCES.CUSTOMERS, ACTIONS.CREATE)
    .input(createCustomerSchema)
    .mutation(async ({ ctx, input }) => {
      const customer = await customerService.findOrCreateCustomer(ctx.organizationId!, {
        external_id: input.external_id || null,
        email: input.email || null,
        phone: input.phone || null,
        name: input.name || null,
        notes: input.notes || null,
        external_metadata: input.external_metadata || null,
      });
      return customer;
    }),

  update: scopedProcedure(RESOURCES.CUSTOMERS, ACTIONS.UPDATE)
    .input(
      z.object({
        id: z.string().uuid(),
        data: updateCustomerSchema,
      }),
    )
    .mutation(async ({ ctx, input }) => {
      try {
        const customer = await customerService.updateCustomer(input.id, ctx.organizationId!, {
          external_id: input.data.external_id,
          email: input.data.email,
          phone: input.data.phone,
          name: input.data.name,
          notes: input.data.notes,
          external_metadata: input.data.external_metadata,
        });

        if (!customer) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Customer not found",
          });
        }

        return customer;
      } catch (error) {
        if (error instanceof TRPCError && error.code === "NOT_FOUND") {
          throw error;
        }
        logger.warn({ err: error }, "Customer update failed");
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Failed to update customer. Check that the external ID is not already in use.",
        });
      }
    }),

  delete: scopedProcedure(RESOURCES.CUSTOMERS, ACTIONS.DELETE)
    .input(z.object({ id: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      const deleted = await customerService.deleteCustomer(input.id, ctx.organizationId!, {
        userId: ctx.user?.id,
        ipAddress: ctx.ipAddress,
        userAgent: ctx.userAgent,
      });

      if (!deleted) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Customer not found",
        });
      }
      await auditLogService.record({
        userId: ctx.user?.id,
        organizationId: ctx.organizationId,
        action: "customer.delete",
        resource: "customer",
        changes: { customerId: input.id },
        ipAddress: ctx.ipAddress,
        userAgent: ctx.userAgent,
      });

      return { success: true };
    }),

  merge: scopedProcedure(RESOURCES.CUSTOMERS, ACTIONS.UPDATE)
    .input(mergeCustomersSchema)
    .mutation(async ({ ctx, input }) => {
      const mergedCustomer = await customerService.mergeCustomers(
        input.sourceCustomerId,
        input.targetCustomerId,
        ctx.organizationId!,
      );

      if (!mergedCustomer) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "One or both customers not found",
        });
      }
      await auditLogService.record({
        userId: ctx.user?.id,
        organizationId: ctx.organizationId,
        action: "customer.merge",
        resource: "customer",
        changes: {
          sourceCustomerId: input.sourceCustomerId,
          targetCustomerId: input.targetCustomerId,
        },
        ipAddress: ctx.ipAddress,
        userAgent: ctx.userAgent,
      });

      return mergedCustomer;
    }),

  /**
   * Suggested merges (D13-13): customer pairs sharing an email or phone. With
   * `customerId`, only the pairs that include that customer.
   */
  mergeSuggestions: scopedProcedure(RESOURCES.CUSTOMERS, ACTIONS.READ)
    .input(z.object({ customerId: z.string().uuid().optional() }).optional())
    .query(async ({ ctx, input }) => {
      const organizationId = ctx.organizationId!;
      const rows = await customerRepository.findMergeSuggestions(organizationId, 100);
      const pairs = input?.customerId
        ? rows.filter(
            (row) => row.customerId === input.customerId || row.duplicateId === input.customerId,
          )
        : rows.slice(0, 20);
      const customers = await customerRepository.findManyInOrganization(
        Array.from(new Set(pairs.flatMap((row) => [row.customerId, row.duplicateId]))),
        organizationId,
      );
      const byId = new Map(customers.map((customer) => [customer.id, customer]));
      return pairs.flatMap((row) => {
        const customer = byId.get(row.customerId);
        const duplicate = byId.get(row.duplicateId);
        return customer && duplicate
          ? [{ reason: row.reason, value: row.value, customer, duplicate }]
          : [];
      });
    }),

  /** "Not the same person": stop suggesting this pair. */
  dismissMergeSuggestion: scopedProcedure(RESOURCES.CUSTOMERS, ACTIONS.UPDATE)
    .input(z.object({ customerId: z.string().uuid(), otherCustomerId: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      if (input.customerId === input.otherCustomerId) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Pick two different customers" });
      }
      await customerRepository.dismissMergeSuggestion(
        ctx.organizationId!,
        input.customerId,
        input.otherCustomerId,
      );
      return { success: true };
    }),

  // Merge persistent public context into a customer by external ID (server-to-server, API key auth)
  // Context is stored in customer.external_metadata and injected into the LLM prompt on every conversation
  addContext: serverToServerProcedure(RESOURCES.CUSTOMERS, ACTIONS.UPDATE)
    .input(
      z.object({
        externalId: z.string(),
        context: publicContextRecord(CUSTOMER_EXTERNAL_METADATA_MAX_BYTES),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const customer = await customerRepository.findByExternalId(
        input.externalId,
        ctx.organizationId!,
      );

      if (!customer) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Customer not found" });
      }

      const merged = { ...(customer.external_metadata ?? {}), ...input.context };
      if (!fitsInBytes(merged, CUSTOMER_EXTERNAL_METADATA_MAX_BYTES)) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Customer context is too large" });
      }
      await customerRepository.update(customer.id, ctx.organizationId!, {
        external_metadata: merged,
      });
      return { success: true };
    }),
});
