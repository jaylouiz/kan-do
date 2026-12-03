import { createNotionClient } from '~/server/utils/notionClient'
import { defineEventHandler, createError } from "h3";
import { getStubbedDataSource, getStubbedDatabases, isNotionStubEnabled, stubSubItems } from "~/server/utils/notionStub";
import { handleNotionError, validateRequest } from "~/server/utils/apiError";

// Define a type for Notion database results
interface NotionDatabase {
  id: string;
  title?: Array<{ plain_text?: string }> | string;
}

export default defineEventHandler(async (event) => {
  // Token arrives via `Authorization: Bearer` header (NotionClientAPI proxy mode);
  // validateRequest throws 400 when it is missing.
  const query = validateRequest(event, ["token"]);
  const token = query.token as string;
  const id = query.id as string;

  if (isNotionStubEnabled(token)) {
    const databases = getStubbedDatabases<Array<{ id: string; title: string; dataSources?: Array<{ id: string; name: string | null }> }>>(token);
    if (id) {
      const database = databases.find((db) => db.id === id);
      if (!database) {
        throw createError({ statusCode: 404, message: "Database not found" });
      }
      // #949: a `subitems` stub token reads the schema here too (the settings page's source), with the sub-item pair
      const firstSource = database.dataSources?.[0];
      if (stubSubItems(token) && firstSource) {
        return { ...database, properties: getStubbedDataSource<{ properties: Record<string, unknown> }>(firstSource.id, token).properties };
      }
      return database;
    }
    return databases.map((db) => ({ id: db.id, title: db.title }));
  }

  const notion = createNotionClient(token, '2022-06-28');

  try {
    // If id is provided, retrieve specific database
    if (id) {
      const response = await notion.databases.retrieve({
        database_id: id,
      });
      return response;
    }

    // Otherwise, list all databases
    const response = await notion.search({
      filter: {
        property: "object",
        value: "database" as "page",
      },
    });

    return response.results.map((db: NotionDatabase) => ({
      id: db.id,
      title: db.title || "Untitled",
    }));
  } catch (error) {
    // 429 with Retry-After, status mapping and the code-only log line, like every other Notion route (#539)
    handleNotionError(error, event);
  }
});
