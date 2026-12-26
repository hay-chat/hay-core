import { z } from 'zod';
    import { zendeskClient } from '../zendesk-client.js';
    import { staffOnly } from '../lib/access.js';

    export const talkTools = [
      {
        name: "get_talk_stats",
        description: "Get Zendesk Talk statistics",
        schema: {},
        handler: async (_args, extra) => {
          try {
            staffOnly(extra);
            const result = await zendeskClient.getTalkStats();
            return {
              content: [{ 
                type: "text", 
                text: JSON.stringify(result, null, 2)
              }]
            };
          } catch (error) {
            return {
              content: [{ type: "text", text: `Error getting Talk stats: ${error.message}` }],
              isError: true
            };
          }
        }
      }
    ];
