// Migration oracle only. Production integrations expose only the Telora compiler.
import {check} from '../vendors/dari/packages/dari-core/src/compiler.ts';
import {packProgram} from '../vendors/dari/packages/dari-model/src/program.ts';
export function legacyCompile(host,source,dialect){
  const program=check(source,host.checker,host.options);
  return packProgram(program,dialect,host.bridge.contract.codec_descriptors,host.bridge.codecs);
}
