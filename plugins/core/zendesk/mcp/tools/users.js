import { z } from 'zod';
    import { zendeskClient } from '../zendesk-client.js';
    import { staffOnly } from '../lib/access.js';

    export const usersTools = [
      {
        name: "list_users",
        description: "List users in Zendesk",
        schema: {
          page: z.number().optional().describe("Page number for pagination"),
          per_page: z.number().optional().describe("Number of users per page (max 100)"),
          role: z.enum(["end-user", "agent", "admin"]).optional().describe("Filter users by role")
        },
        handler: async ({ page, per_page, role }, extra) => {
          try {
            staffOnly(extra);
            const params = { page, per_page, role };
            const result = await zendeskClient.listUsers(params);
            return {
              content: [{ 
                type: "text", 
                text: JSON.stringify(result, null, 2)
              }]
            };
          } catch (error) {
            return {
              content: [{ type: "text", text: `Error listing users: ${error.message}` }],
              isError: true
            };
          }
        }
      },
      {
        name: "get_user",
        description: "Get a specific user by ID",
        schema: {
          id: z.number().describe("User ID")
        },
        handler: async ({ id }, extra) => {
          try {
            staffOnly(extra);
            const result = await zendeskClient.getUser(id);
            return {
              content: [{ 
                type: "text", 
                text: JSON.stringify(result, null, 2)
              }]
            };
          } catch (error) {
            return {
              content: [{ type: "text", text: `Error getting user: ${error.message}` }],
              isError: true
            };
          }
        }
      },
      {
        name: "create_user",
        description: "Create a new user",
        schema: {
          name: z.string().describe("User's full name"),
          email: z.string().email().describe("User's email address"),
          phone: z.string().optional().describe("User's phone number"),
          organization_id: z.number().optional().describe("ID of the user's organization"),
          tags: z.array(z.string()).optional().describe("Tags for the user"),
          notes: z.string().optional().describe("Notes about the user")
        },
        handler: async ({ name, email, phone, organization_id, tags, notes }) => {
          try {
            // Staff accounts are managed in Zendesk itself: this tool only makes customers.
            const userData = {
              name,
              email,
              role: "end-user",
              phone,
              organization_id,
              tags,
              notes
            };
            
            const result = await zendeskClient.createUser(userData);
            return {
              content: [{ 
                type: "text", 
                text: `User created successfully!\n\n${JSON.stringify(result, null, 2)}`
              }]
            };
          } catch (error) {
            return {
              content: [{ type: "text", text: `Error creating user: ${error.message}` }],
              isError: true
            };
          }
        }
      },
      {
        name: "update_user",
        description: "Update an existing user",
        schema: {
          id: z.number().describe("User ID to update"),
          name: z.string().optional().describe("Updated user's name"),
          email: z.string().email().optional().describe("Updated email address"),
          phone: z.string().optional().describe("Updated phone number"),
          organization_id: z.number().optional().describe("Updated organization ID"),
          tags: z.array(z.string()).optional().describe("Updated tags for the user"),
          notes: z.string().optional().describe("Updated notes about the user")
        },
        handler: async ({ id, name, email, phone, organization_id, tags, notes }) => {
          try {
            // Staff accounts are managed in Zendesk itself: this tool only edits customers.
            const current = await zendeskClient.getUser(id);
            if (current?.user?.role !== "end-user") {
              return {
                content: [{ type: "text", text: "Error updating user: only customer (end-user) records can be updated here." }],
                isError: true
              };
            }
            const userData = {};
            
            if (name !== undefined) userData.name = name;
            if (email !== undefined) userData.email = email;
            if (phone !== undefined) userData.phone = phone;
            if (organization_id !== undefined) userData.organization_id = organization_id;
            if (tags !== undefined) userData.tags = tags;
            if (notes !== undefined) userData.notes = notes;
            
            const result = await zendeskClient.updateUser(id, userData);
            return {
              content: [{ 
                type: "text", 
                text: `User updated successfully!\n\n${JSON.stringify(result, null, 2)}`
              }]
            };
          } catch (error) {
            return {
              content: [{ type: "text", text: `Error updating user: ${error.message}` }],
              isError: true
            };
          }
        }
      },
      {
        name: "delete_user",
        description: "Delete a user",
        schema: {
          id: z.number().describe("User ID to delete")
        },
        handler: async ({ id }) => {
          try {
            await zendeskClient.deleteUser(id);
            return {
              content: [{ 
                type: "text", 
                text: `User ${id} deleted successfully!`
              }]
            };
          } catch (error) {
            return {
              content: [{ type: "text", text: `Error deleting user: ${error.message}` }],
              isError: true
            };
          }
        }
      }
    ];
