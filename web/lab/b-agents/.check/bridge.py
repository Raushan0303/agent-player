import sys,json,re
h=open(sys.argv[1]).read()
defs={k:int(v,0) for k,v in re.findall(r'^#define\s+GL_(\w+)\s+(0x[0-9A-Fa-f]+|\d+)\b',h,re.M)}
json.dump(defs,open('.check/enums.json','w'))
funcs = set(re.findall(r'\b_?gl\.([a-z]\w+)\b',open('../vendor/three/three.module.js').read()))
funcs.update(['getIntegerv','getShaderiv','getProgramiv','genVertexArrays','genBuffers','genFramebuffers','genRenderbuffers','genTextures','checkFramebufferStatus'])
print("""
#define GL_SILENCE_DEPRECATION
#include <OpenGL/OpenGL.h>
#include <OpenGL/gl3.h>
#include <node_api.h>
#include <string>
#include <cstdio>
#include <cstdint>
static napi_value call(napi_env e,napi_callback_info info){
 napi_value a[20],val; size_t size=20;
 napi_get_cb_info(e,info,&size,a,NULL,NULL);
 char name[200]; napi_get_value_string_utf8(e,a[0],name,200,nullptr);
 std::string fn(name);
 double x[20]={}; void *p[20]={}; std::string s[20];
 for(int i=0;i<size-1;i++){
  napi_value v=a[i+1];napi_valuetype type; napi_typeof(e,v,&type);
  if(type==napi_number){napi_get_value_double(e,v,&x[i]); p[i]=(void*)(uintptr_t)x[i];}
  if(type==napi_boolean){bool b;napi_get_value_bool(e,v,&b); x[i]=b;}
  if(type==napi_object) {size_t z;napi_typedarray_type k;napi_get_typedarray_info(e,v,&k,&z,&p[i],NULL,NULL);}
  if(type==napi_string) {size_t z; napi_get_value_string_utf8(e,v,NULL,0,&z);s[i].resize(z);napi_get_value_string_utf8(e,v,s[i].data(),z+1,&z);p[i]=s[i].data();}
 }
 double ret=0;
 if(fn=="init"){
 CGLPixelFormatAttribute attrs[]={kCGLPFAOpenGLProfile,(CGLPixelFormatAttribute)0x4100,kCGLPFARendererID,(CGLPixelFormatAttribute)0x20400,(CGLPixelFormatAttribute)0};
 CGLPixelFormatObj pix;CGLContextObj ctx; int c; CGLChoosePixelFormat(attrs,&pix,&c); CGLCreateContext(pix,NULL,&ctx); CGLSetCurrentContext(ctx); glEnable(GL_PROGRAM_POINT_SIZE);fprintf(stderr,"%s\\n",glGetString(GL_RENDERER));}
 else if(fn=="shaderSource"){const char *str=s[1].c_str();glShaderSource(x[0],1,&str,NULL);}
""")
for typ, fn, params in re.findall(r'GLAPI (\w+) APIENTRY gl(\w+) \(([^)]*)\)',h):
 name=fn[0].lower()+fn[1:]
 if name not in funcs or name in ('shaderSource','fenceSync','deleteSync'):continue
 args=[]
 for i,arg in enumerate(params.split(',')):
  if arg=='void':continue
  if '*' in arg:args.append('('+arg[:arg.rindex('*')+1]+')p[%s]'%i)
  else:args.append('x[%s]'%i)
 print('else if(fn=="%s") %sgl%s(%s);'%(name,'ret=' if typ!='void' else '',fn,','.join(args)))
print("""
 else fprintf(stderr,"unimplemented %s\\n",name);
 int err=glGetError(); if(err) fprintf(stderr,"error %x %s: %g %g %g %g %g\\n",err,name,x[0],x[1],x[2],x[3],x[4]);
 napi_create_double(e,ret,&val); return val;
}
NAPI_MODULE_INIT() {napi_value fn;napi_create_function(env,"call",4,call,NULL,&fn);return fn;}
""")
