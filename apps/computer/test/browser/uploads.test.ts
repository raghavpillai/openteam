import {test,expect} from 'bun:test';
import {chmod,mkdtemp,mkdir,realpath,writeFile,rm,symlink,truncate} from 'node:fs/promises';
import {tmpdir} from 'node:os';import {join} from 'node:path';
import {uploadPayloads} from '../../src/browser/uploads';
test('upload reader bounds files and preserves empty/Unicode data without expanding workspace access',async()=>{
 const root=await mkdtemp(join(tmpdir(),'upload-reader-'));const workspace=join(root,'workspace');await mkdir(workspace);
 try {
  const allowed=join(workspace,'résumé.txt');await writeFile(allowed,'café 日本語');
  const empty=join(workspace,'empty.txt');await writeFile(empty,'');
  const result=await uploadPayloads([allowed,empty],workspace);expect(result[0]!.buffer.toString()).toBe('café 日本語');expect(result[1]!.buffer.length).toBe(0);
  const outside=join(root,'outside');await writeFile(outside,'canary');await symlink(outside,join(workspace,'alias'));
  await expect(uploadPayloads([outside],workspace)).rejects.toThrow('outside');
  await expect(uploadPayloads([join(workspace,'alias')],workspace)).rejects.toThrow();
  const hidden=join(workspace,'.private');await writeFile(hidden,'canary');await expect(uploadPayloads([hidden],workspace)).rejects.toThrow();
  await expect(uploadPayloads([allowed],workspace,[workspace])).rejects.toThrow();
  await expect(uploadPayloads(['relative.txt'],workspace)).rejects.toThrow('absolute');
  await expect(uploadPayloads(Array(11).fill(allowed),workspace)).rejects.toThrow('ten');
  const huge=join(workspace,'large.bin');await writeFile(huge,'');await truncate(huge,25*1024*1024+1);await expect(uploadPayloads([huge],workspace)).rejects.toThrow('limit');
 }finally{await rm(root,{recursive:true,force:true});}
});
test('a file the bot was sent in its own conversation uploads from its attachment folder; the rest of agent data does not',async()=>{
 const root=await realpath(await mkdtemp(join(tmpdir(),'upload-attachments-')));await chmod(root,0o755);const workspace=join(root,'workspace');await mkdir(workspace);
 // As on the computer: agent data is reached through a link, and the bot is told paths under the link. Files are read as the agent's user.
 const data=join(root,'sand-data'),alias=join(root,'agent-data');await mkdir(join(data,'agents','bot-a','attachments'),{recursive:true});await mkdir(join(data,'agents','bot-b','attachments'),{recursive:true});await symlink(data,alias);
 try {
  const told=join(alias,'agents','bot-a','attachments','photo.jpeg');await writeFile(told,'jpeg bytes');
  const own=[join(alias,'agents','bot-a','attachments')];
  await expect(uploadPayloads([told],workspace,[join(root,'pi-agent')])).rejects.toThrow('outside the allowed workspace root');
  const [file]=await uploadPayloads([told],workspace,[join(root,'pi-agent')],own);
  expect(file).toMatchObject({name:'photo.jpeg',mimeType:'image/jpeg'});expect(file!.buffer.toString()).toBe('jpeg bytes');
  // The same file named without the link.
  expect((await uploadPayloads([join(data,'agents','bot-a','attachments','photo.jpeg')],workspace,[],own))[0]!.buffer.toString()).toBe('jpeg bytes');
  const settings=join(data,'settings.json');await writeFile(settings,'{"secret":true}');
  const store=join(data,'agents','bot-a','store.db');await writeFile(store,'db');
  const others=join(data,'agents','bot-b','attachments','photo.jpeg');await writeFile(others,'theirs');
  for(const path of [settings,store,others,join(alias,'settings.json'),join(alias,'agents','bot-a','store.db'),join(alias,'agents','bot-a','attachments','..','store.db')])
   await expect(uploadPayloads([path],workspace,[],own)).rejects.toThrow('outside the allowed workspace root');
  // A link inside the folder cannot lead back out of it.
  await symlink(settings,join(data,'agents','bot-a','attachments','leak.json'));
  await expect(uploadPayloads([join(alias,'agents','bot-a','attachments','leak.json')],workspace,[],own)).rejects.toThrow();
  // No attachments have arrived yet: the folder is not there, and the workspace still works.
  const allowed=join(workspace,'notes.txt');await writeFile(allowed,'notes');
  expect((await uploadPayloads([allowed],workspace,[],[join(alias,'agents','bot-c','attachments')]))[0]!.buffer.toString()).toBe('notes');
 }finally{await rm(root,{recursive:true,force:true});}
});
