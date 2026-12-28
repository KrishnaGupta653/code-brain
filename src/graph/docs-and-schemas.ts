import path from "path";
import { logger, scanSourceFiles } from "../utils/index.js";
import { GraphModel } from "./model.js";

// Skipped at any depth, on top of what the project excludes
const NEVER_READ = ['node_modules', 'dist', 'build', '.git'];

/**
 * Add documentation files to the graph
 */
export async function addDocumentation(graph: GraphModel, projectRoot: string, exclude: string[]): Promise<void> {
  const { DocumentationBuilder } = await import('./documentation-builder.js');
  
  const docFiles = scanSourceFiles(projectRoot, ['*.md', '*.mdx', '*.markdown'], [...NEVER_READ, ...exclude]).filter((file) => {
    const folders = path.relative(projectRoot, path.dirname(file)).split(path.sep);
    return folders[0] === '' ||
      folders.includes('docs') ||
      folders.includes('documentation') ||
      ['README.md', 'CHANGELOG.md', 'CONTRIBUTING.md'].includes(path.basename(file));
  });
  
  if (docFiles.length === 0) {
    logger.info('No documentation files found');
    return;
  }
  
  logger.info(`Found ${docFiles.length} documentation files`);
  
  // Create documentation builder
  const docBuilder = new DocumentationBuilder(graph, projectRoot);
  
  // Add documentation with progress tracking
  const ora = (await import('ora')).default;
  const spinner = ora({
    text: `Processing documentation: 0/${docFiles.length}`,
    spinner: 'dots',
  }).start();
  
  docBuilder.addDocumentation(docFiles, (current, total) => {
    const percentage = Math.round((current / total) * 100);
    spinner.text = `Processing documentation: ${current}/${total} (${percentage}%)`;
  });
  
  const stats = docBuilder.getStats();
  spinner.succeed(
    `Processed ${stats.totalDocs} documentation sections, ` +
    `${stats.totalExamples} examples, ` +
    `linked to ${stats.linkedSymbols} symbols (${stats.coverage.toFixed(1)}% coverage)`
  );
}

/**
 * Add API schemas to the graph
 */
export async function addAPISchemas(graph: GraphModel, projectRoot: string, exclude: string[]): Promise<void> {
  const { APIBuilder } = await import('./api-builder.js');
  const { OpenAPIParser } = await import('../parser/openapi.js');
  const { GraphQLSchemaParser } = await import('../parser/graphql-schema.js');
  
  // A bare name matches at any depth.
  const patterns = [
    'openapi.yaml',
    'openapi.yml',
    'openapi.json',
    'swagger.yaml',
    'swagger.yml',
    'swagger.json',
    'api-spec.yaml',
    'api-spec.yml',
    '*.graphql',
    '*.gql',
  ];
  const schemaFiles = scanSourceFiles(projectRoot, patterns, [...NEVER_READ, 'test', 'tests', '__tests__', 'testdata', ...exclude])
    .filter((file) => OpenAPIParser.isOpenAPIFile(file) || GraphQLSchemaParser.isGraphQLFile(file));
  
  if (schemaFiles.length === 0) {
    logger.info('No API schema files found');
    return;
  }
  
  logger.info(`Found ${schemaFiles.length} API schema files`);
  
  // Create API builder
  const apiBuilder = new APIBuilder(graph, projectRoot);
  
  // Add API schemas with progress tracking
  const ora = (await import('ora')).default;
  const spinner = ora({
    text: `Processing API schemas: 0/${schemaFiles.length}`,
    spinner: 'dots',
  }).start();
  
  apiBuilder.addAPISchemas(schemaFiles, (current, total) => {
    const percentage = Math.round((current / total) * 100);
    spinner.text = `Processing API schemas: ${current}/${total} (${percentage}%)`;
  });
  
  const stats = apiBuilder.getStats();
  spinner.succeed(
    `Processed ${stats.totalSchemas} API schemas, ` +
    `${stats.totalEndpoints} REST endpoints, ` +
    `${stats.totalOperations} GraphQL operations, ` +
    `${stats.totalTypes} types, ` +
    `linked ${stats.linkedHandlers} handlers (${stats.coverage.toFixed(1)}% coverage)`
  );
}
