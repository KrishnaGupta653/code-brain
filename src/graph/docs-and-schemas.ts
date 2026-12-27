import fs from "fs";
import path from "path";
import { logger } from "../utils/index.js";
import { GraphModel } from "./model.js";

/**
 * Add documentation files to the graph
 */
export async function addDocumentation(graph: GraphModel, projectRoot: string, includePatterns?: string[]): Promise<void> {
  const { DocumentationBuilder } = await import('./documentation-builder.js');
  const { MarkdownParser } = await import('../parser/markdown.js');
  
  // Default patterns for documentation files
  const patterns = includePatterns || [
    'README.md',
    'CHANGELOG.md',
    'CONTRIBUTING.md',
    'docs/**/*.md',
    'documentation/**/*.md',
    '*.md',
  ];
  
  // Find documentation files by walking the directory
  const docFiles: string[] = [];
  
  const walk = (dir: string): void => {
    if (!fs.existsSync(dir)) {
      return;
    }
    
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      const relativePath = path.relative(projectRoot, fullPath);
      
      // Skip excluded directories
      if (
        relativePath.includes('node_modules') ||
        relativePath.includes('dist') ||
        relativePath.includes('build') ||
        relativePath.includes('.git')
      ) {
        continue;
      }
      
      if (entry.isDirectory()) {
        walk(fullPath);
        continue;
      }
      
      // Check if it's a markdown file
      if (MarkdownParser.isMarkdownFile(fullPath)) {
        // Check if it matches any of the patterns
        const shouldInclude = patterns.some(pattern => {
          if (pattern === '*.md') {
            return path.dirname(fullPath) === projectRoot;
          }
          if (pattern.includes('**')) {
            const regex = new RegExp(
              pattern.replace(/\*\*/g, '.*').replace(/\*/g, '[^/]*')
            );
            return regex.test(relativePath);
          }
          return relativePath === pattern || relativePath.endsWith('/' + pattern);
        });
        
        if (shouldInclude) {
          docFiles.push(fullPath);
        }
      }
    }
  };
  
  walk(projectRoot);
  
  // Remove duplicates
  const uniqueDocFiles = Array.from(new Set(docFiles)).sort();
  
  if (uniqueDocFiles.length === 0) {
    logger.info('No documentation files found');
    return;
  }
  
  logger.info(`Found ${uniqueDocFiles.length} documentation files`);
  
  // Create documentation builder
  const docBuilder = new DocumentationBuilder(graph, projectRoot);
  
  // Add documentation with progress tracking
  const ora = (await import('ora')).default;
  const spinner = ora({
    text: `Processing documentation: 0/${uniqueDocFiles.length}`,
    spinner: 'dots',
  }).start();
  
  docBuilder.addDocumentation(uniqueDocFiles, (current, total) => {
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
export async function addAPISchemas(graph: GraphModel, projectRoot: string, includePatterns?: string[]): Promise<void> {
  const { APIBuilder } = await import('./api-builder.js');
  const { OpenAPIParser } = await import('../parser/openapi.js');
  const { GraphQLSchemaParser } = await import('../parser/graphql-schema.js');
  
  // Default patterns for API schema files
  const patterns = includePatterns || [
    '**/openapi.yaml',
    '**/openapi.yml',
    '**/openapi.json',
    '**/swagger.yaml',
    '**/swagger.yml',
    '**/swagger.json',
    '**/api-spec.yaml',
    '**/api-spec.yml',
    '**/schema.graphql',
    '**/schema.gql',
    '**/*.graphql',
    '**/*.gql',
  ];
  
  // Find API schema files by walking the directory
  const schemaFiles: string[] = [];
  
  const walk = (dir: string): void => {
    if (!fs.existsSync(dir)) {
      return;
    }
    
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      const relativePath = path.relative(projectRoot, fullPath);
      
      // Skip excluded directories
      if (
        relativePath.includes('node_modules') ||
        relativePath.includes('dist') ||
        relativePath.includes('build') ||
        relativePath.includes('.git') ||
        relativePath.includes('test') ||
        relativePath.includes('tests')
      ) {
        continue;
      }
      
      if (entry.isDirectory()) {
        walk(fullPath);
        continue;
      }
      
      // Check if it's an API schema file
      if (OpenAPIParser.isOpenAPIFile(fullPath) || GraphQLSchemaParser.isGraphQLFile(fullPath)) {
        // Check if it matches any of the patterns
        const shouldInclude = patterns.some(pattern => {
          // Simple filename match
          if (!pattern.includes('/') && !pattern.includes('*')) {
            return entry.name === pattern;
          }
          
          // Escape dots first, then handle wildcards
          let regexPattern = pattern.replace(/\./g, '\\.');
          
          // Pattern with **
          if (pattern.includes('**')) {
            regexPattern = regexPattern
              .replace(/\*\*/g, '.*')  // ** matches any path
              .replace(/\*/g, '[^/]*'); // * matches any filename part
          } else if (pattern.includes('*')) {
            regexPattern = regexPattern.replace(/\*/g, '[^/]*');
          }
          
          const regex = new RegExp('^' + regexPattern + '$');
          const normalizedPath = relativePath.replace(/\\/g, '/');
          return regex.test(normalizedPath);
        });
        
        if (shouldInclude) {
          schemaFiles.push(fullPath);
        }
      }
    }
  };
  
  walk(projectRoot);
  
  // Remove duplicates
  const uniqueSchemaFiles = Array.from(new Set(schemaFiles)).sort();
  
  if (uniqueSchemaFiles.length === 0) {
    logger.info('No API schema files found');
    return;
  }
  
  logger.info(`Found ${uniqueSchemaFiles.length} API schema files`);
  
  // Create API builder
  const apiBuilder = new APIBuilder(graph, projectRoot);
  
  // Add API schemas with progress tracking
  const ora = (await import('ora')).default;
  const spinner = ora({
    text: `Processing API schemas: 0/${uniqueSchemaFiles.length}`,
    spinner: 'dots',
  }).start();
  
  apiBuilder.addAPISchemas(uniqueSchemaFiles, (current, total) => {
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
