const { Type } = require('@google/genai');

const string = (description) => ({ type: Type.STRING, description });
const object = (properties, required) => ({ type: Type.OBJECT, properties, required });
const array = (items, description) => ({ type: Type.ARRAY, items, description });

const TOOL_DECLARATIONS = [
  { name: 'list_files', description: 'List files and folders in a permitted directory. Supports recursive listings, extension filters, depth and result limits.', parameters: object({ path: string('Authorized workspace-relative directory'), recursive: { type: Type.BOOLEAN }, extensions: array(string('Extension such as .pdf'), 'Optional extension filters'), max_depth: { type: Type.INTEGER }, limit: { type: Type.INTEGER } }, ['path']) },
  { name: 'get_file_metadata', description: 'Inspect metadata for one permitted file.', parameters: object({ path: string('Authorized workspace-relative file path') }, ['path']) },
  { name: 'read_text_file', description: 'Read a small permitted UTF-8 text file.', parameters: object({ path: string('Authorized workspace-relative file path') }, ['path']) },
  { name: 'read_file', description: 'Read a permitted text file. For PDF, DOCX or XLSX use read_document.', parameters: object({ path: string('Authorized workspace-relative text file path') }, ['path']) },
  { name: 'search_files', description: 'Search authorized files by filename or supported text content.', parameters: object({ path: string('Authorized starting directory'), query: string('Case-insensitive search text'), search_content: { type: Type.BOOLEAN }, extensions: array(string('Optional extension filter')), max_depth: { type: Type.INTEGER }, limit: { type: Type.INTEGER } }, ['path', 'query']) },
  { name: 'create_folder', description: 'Create a directory within an approved write grant.', parameters: object({ path: string('Authorized destination directory') }, ['path']) },
  { name: 'rename_file', description: 'Rename a file inside an authorized workspace. Preserve the extension unless the user explicitly requested an extension change. Destination collisions require approval.', parameters: object({ source: string('Current file path'), destination: string('New file path'), allow_extension_change: { type: Type.BOOLEAN, description: 'Set true only if the user explicitly asked to change the extension.' } }, ['source', 'destination']) },
  { name: 'move_file', description: 'Move a file inside authorized workspaces. Destination collisions require approval.', parameters: object({ source: string('Source file path'), destination: string('Destination file path') }, ['source', 'destination']) },
  { name: 'copy_file', description: 'Copy a file inside authorized workspaces. Destination collisions require approval.', parameters: object({ source: string('Source file path'), destination: string('Destination file path') }, ['source', 'destination']) },
  { name: 'delete_file', description: 'Move a file to recoverable FlowPack trash. Requires explicit approval and an approved delete grant.', parameters: object({ path: string('File to move into recoverable trash') }, ['path']) },
  { name: 'read_document', description: 'Extract bounded readable content and structure from PDF, DOCX, PPTX, XLSX, XLSM, TXT, Python (.py), C (.c/.h), or other supported text files.', parameters: object({ path: string('Authorized document path'), max_chars: { type: Type.INTEGER } }, ['path']) },
  { name: 'generate_report', description: 'Generate an actual PDF, DOCX or Markdown report in an authorized directory. Existing outputs require approval.', parameters: object({ path: string('Output path ending in .pdf, .docx or .md'), content: string('Report text or markdown') }, ['path', 'content']) },
  { name: 'create_spreadsheet', description: 'Create and save a real XLSX workbook with worksheets, columns and rows. Existing outputs require approval.', parameters: object({ path: string('Output .xlsx path'), sheets: array(object({ name: string('Worksheet name'), columns: array(object({ header: string('Column heading'), key: string('Column key'), width: { type: Type.INTEGER } }, ['header', 'key']), 'Columns'), rows: array(object({ values: array(string('Cell value'), 'Values in column order') }, ['values']), 'Rows in column order') }, ['name', 'columns', 'rows']), 'Worksheets') }, ['path', 'sheets']) },
  { name: 'organize_files', description: 'Apply a validated list of move operations inside approved sandbox paths.', parameters: object({ operations: array(object({ source: string('Source path'), destination: string('Destination path') }, ['source', 'destination']), 'Move operations') }, ['operations']) }
];

const TOOL_NAMES = new Set(TOOL_DECLARATIONS.map((tool) => tool.name));
module.exports = { TOOL_DECLARATIONS, TOOL_NAMES };
