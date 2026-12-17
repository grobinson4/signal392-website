import {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {StdioServerTransport} from '@modelcontextprotocol/sdk/server/stdio.js';
import {snapshot} from './audit.mjs';

const server=new McpServer({name:'verify-sandbox',version:'0.1.0'});
server.registerTool('verify_sandbox_audit',{
  description:'Read the local Signal392 sandbox payment snapshot. USD cents. Use allowanceMatches to check the gross cap. Refunds reduce net spend without restoring spending capacity.',
  inputSchema:{},annotations:{readOnlyHint:true,openWorldHint:false,destructiveHint:false}
},async()=>{
  try{return {content:[{type:'text',text:JSON.stringify(await snapshot())}]};}
  catch{return {isError:true,content:[{type:'text',text:'Fresh sandbox snapshot unavailable. Run the M7 monitor.'}]};}
});
await server.connect(new StdioServerTransport());
