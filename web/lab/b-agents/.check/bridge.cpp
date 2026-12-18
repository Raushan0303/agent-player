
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
 CGLPixelFormatObj pix;CGLContextObj ctx; int c; CGLChoosePixelFormat(attrs,&pix,&c); CGLCreateContext(pix,NULL,&ctx); CGLSetCurrentContext(ctx); glEnable(GL_PROGRAM_POINT_SIZE);fprintf(stderr,"%s\n",glGetString(GL_RENDERER));}
 else if(fn=="shaderSource"){const char *str=s[1].c_str();glShaderSource(x[0],1,&str,NULL);}

else if(fn=="cullFace") glCullFace(x[0]);
else if(fn=="frontFace") glFrontFace(x[0]);
else if(fn=="lineWidth") glLineWidth(x[0]);
else if(fn=="scissor") glScissor(x[0],x[1],x[2],x[3]);
else if(fn=="texParameterf") glTexParameterf(x[0],x[1],x[2]);
else if(fn=="texParameteri") glTexParameteri(x[0],x[1],x[2]);
else if(fn=="texImage2D") glTexImage2D(x[0],x[1],x[2],x[3],x[4],x[5],x[6],x[7],( const GLvoid *)p[8]);
else if(fn=="clear") glClear(x[0]);
else if(fn=="clearColor") glClearColor(x[0],x[1],x[2],x[3]);
else if(fn=="clearStencil") glClearStencil(x[0]);
else if(fn=="clearDepth") glClearDepth(x[0]);
else if(fn=="stencilMask") glStencilMask(x[0]);
else if(fn=="colorMask") glColorMask(x[0],x[1],x[2],x[3]);
else if(fn=="depthMask") glDepthMask(x[0]);
else if(fn=="disable") glDisable(x[0]);
else if(fn=="enable") glEnable(x[0]);
else if(fn=="finish") glFinish();
else if(fn=="flush") glFlush();
else if(fn=="blendFunc") glBlendFunc(x[0],x[1]);
else if(fn=="stencilFunc") glStencilFunc(x[0],x[1],x[2]);
else if(fn=="stencilOp") glStencilOp(x[0],x[1],x[2]);
else if(fn=="depthFunc") glDepthFunc(x[0]);
else if(fn=="pixelStorei") glPixelStorei(x[0],x[1]);
else if(fn=="readBuffer") glReadBuffer(x[0]);
else if(fn=="readPixels") glReadPixels(x[0],x[1],x[2],x[3],x[4],x[5],( GLvoid *)p[6]);
else if(fn=="getError") ret=glGetError();
else if(fn=="getIntegerv") glGetIntegerv(x[0],( GLint *)p[1]);
else if(fn=="viewport") glViewport(x[0],x[1],x[2],x[3]);
else if(fn=="drawArrays") glDrawArrays(x[0],x[1],x[2]);
else if(fn=="drawElements") glDrawElements(x[0],x[1],x[2],( const GLvoid *)p[3]);
else if(fn=="polygonOffset") glPolygonOffset(x[0],x[1]);
else if(fn=="copyTexSubImage2D") glCopyTexSubImage2D(x[0],x[1],x[2],x[3],x[4],x[5],x[6],x[7]);
else if(fn=="texSubImage2D") glTexSubImage2D(x[0],x[1],x[2],x[3],x[4],x[5],x[6],x[7],( const GLvoid *)p[8]);
else if(fn=="bindTexture") glBindTexture(x[0],x[1]);
else if(fn=="genTextures") glGenTextures(x[0],( GLuint *)p[1]);
else if(fn=="blendColor") glBlendColor(x[0],x[1],x[2],x[3]);
else if(fn=="blendEquation") glBlendEquation(x[0]);
else if(fn=="texImage3D") glTexImage3D(x[0],x[1],x[2],x[3],x[4],x[5],x[6],x[7],x[8],( const GLvoid *)p[9]);
else if(fn=="texSubImage3D") glTexSubImage3D(x[0],x[1],x[2],x[3],x[4],x[5],x[6],x[7],x[8],x[9],( const GLvoid *)p[10]);
else if(fn=="copyTexSubImage3D") glCopyTexSubImage3D(x[0],x[1],x[2],x[3],x[4],x[5],x[6],x[7],x[8]);
else if(fn=="activeTexture") glActiveTexture(x[0]);
else if(fn=="compressedTexImage3D") glCompressedTexImage3D(x[0],x[1],x[2],x[3],x[4],x[5],x[6],x[7],( const GLvoid *)p[8]);
else if(fn=="compressedTexImage2D") glCompressedTexImage2D(x[0],x[1],x[2],x[3],x[4],x[5],x[6],( const GLvoid *)p[7]);
else if(fn=="compressedTexSubImage3D") glCompressedTexSubImage3D(x[0],x[1],x[2],x[3],x[4],x[5],x[6],x[7],x[8],x[9],( const GLvoid *)p[10]);
else if(fn=="compressedTexSubImage2D") glCompressedTexSubImage2D(x[0],x[1],x[2],x[3],x[4],x[5],x[6],x[7],( const GLvoid *)p[8]);
else if(fn=="blendFuncSeparate") glBlendFuncSeparate(x[0],x[1],x[2],x[3]);
else if(fn=="bindBuffer") glBindBuffer(x[0],x[1]);
else if(fn=="genBuffers") glGenBuffers(x[0],( GLuint *)p[1]);
else if(fn=="bufferData") glBufferData(x[0],x[1],( const GLvoid *)p[2],x[3]);
else if(fn=="bufferSubData") glBufferSubData(x[0],x[1],x[2],( const GLvoid *)p[3]);
else if(fn=="getBufferSubData") glGetBufferSubData(x[0],x[1],x[2],( GLvoid *)p[3]);
else if(fn=="blendEquationSeparate") glBlendEquationSeparate(x[0],x[1]);
else if(fn=="drawBuffers") glDrawBuffers(x[0],( const GLenum *)p[1]);
else if(fn=="attachShader") glAttachShader(x[0],x[1]);
else if(fn=="bindAttribLocation") glBindAttribLocation(x[0],x[1],( const GLchar *)p[2]);
else if(fn=="compileShader") glCompileShader(x[0]);
else if(fn=="createProgram") ret=glCreateProgram();
else if(fn=="createShader") ret=glCreateShader(x[0]);
else if(fn=="deleteProgram") glDeleteProgram(x[0]);
else if(fn=="deleteShader") glDeleteShader(x[0]);
else if(fn=="detachShader") glDetachShader(x[0],x[1]);
else if(fn=="disableVertexAttribArray") glDisableVertexAttribArray(x[0]);
else if(fn=="enableVertexAttribArray") glEnableVertexAttribArray(x[0]);
else if(fn=="getActiveAttrib") glGetActiveAttrib(x[0],x[1],x[2],( GLsizei *)p[3],( GLint *)p[4],( GLenum *)p[5],( GLchar *)p[6]);
else if(fn=="getActiveUniform") glGetActiveUniform(x[0],x[1],x[2],( GLsizei *)p[3],( GLint *)p[4],( GLenum *)p[5],( GLchar *)p[6]);
else if(fn=="getAttribLocation") ret=glGetAttribLocation(x[0],( const GLchar *)p[1]);
else if(fn=="getProgramiv") glGetProgramiv(x[0],x[1],( GLint *)p[2]);
else if(fn=="getProgramInfoLog") glGetProgramInfoLog(x[0],x[1],( GLsizei *)p[2],( GLchar *)p[3]);
else if(fn=="getShaderiv") glGetShaderiv(x[0],x[1],( GLint *)p[2]);
else if(fn=="getShaderInfoLog") glGetShaderInfoLog(x[0],x[1],( GLsizei *)p[2],( GLchar *)p[3]);
else if(fn=="getShaderSource") glGetShaderSource(x[0],x[1],( GLsizei *)p[2],( GLchar *)p[3]);
else if(fn=="getUniformLocation") ret=glGetUniformLocation(x[0],( const GLchar *)p[1]);
else if(fn=="linkProgram") glLinkProgram(x[0]);
else if(fn=="useProgram") glUseProgram(x[0]);
else if(fn=="uniform1f") glUniform1f(x[0],x[1]);
else if(fn=="uniform2f") glUniform2f(x[0],x[1],x[2]);
else if(fn=="uniform3f") glUniform3f(x[0],x[1],x[2],x[3]);
else if(fn=="uniform4f") glUniform4f(x[0],x[1],x[2],x[3],x[4]);
else if(fn=="uniform1i") glUniform1i(x[0],x[1]);
else if(fn=="uniform2i") glUniform2i(x[0],x[1],x[2]);
else if(fn=="uniform3i") glUniform3i(x[0],x[1],x[2],x[3]);
else if(fn=="uniform4i") glUniform4i(x[0],x[1],x[2],x[3],x[4]);
else if(fn=="uniform1fv") glUniform1fv(x[0],x[1],( const GLfloat *)p[2]);
else if(fn=="uniform2fv") glUniform2fv(x[0],x[1],( const GLfloat *)p[2]);
else if(fn=="uniform3fv") glUniform3fv(x[0],x[1],( const GLfloat *)p[2]);
else if(fn=="uniform4fv") glUniform4fv(x[0],x[1],( const GLfloat *)p[2]);
else if(fn=="uniform1iv") glUniform1iv(x[0],x[1],( const GLint *)p[2]);
else if(fn=="uniform2iv") glUniform2iv(x[0],x[1],( const GLint *)p[2]);
else if(fn=="uniform3iv") glUniform3iv(x[0],x[1],( const GLint *)p[2]);
else if(fn=="uniform4iv") glUniform4iv(x[0],x[1],( const GLint *)p[2]);
else if(fn=="uniformMatrix2fv") glUniformMatrix2fv(x[0],x[1],x[2],( const GLfloat *)p[3]);
else if(fn=="uniformMatrix3fv") glUniformMatrix3fv(x[0],x[1],x[2],( const GLfloat *)p[3]);
else if(fn=="uniformMatrix4fv") glUniformMatrix4fv(x[0],x[1],x[2],( const GLfloat *)p[3]);
else if(fn=="vertexAttrib1fv") glVertexAttrib1fv(x[0],( const GLfloat *)p[1]);
else if(fn=="vertexAttrib2fv") glVertexAttrib2fv(x[0],( const GLfloat *)p[1]);
else if(fn=="vertexAttrib3fv") glVertexAttrib3fv(x[0],( const GLfloat *)p[1]);
else if(fn=="vertexAttrib4fv") glVertexAttrib4fv(x[0],( const GLfloat *)p[1]);
else if(fn=="vertexAttribPointer") glVertexAttribPointer(x[0],x[1],x[2],x[3],x[4],( const GLvoid *)p[5]);
else if(fn=="bindBufferBase") glBindBufferBase(x[0],x[1],x[2]);
else if(fn=="vertexAttribIPointer") glVertexAttribIPointer(x[0],x[1],x[2],x[3],( const GLvoid *)p[4]);
else if(fn=="uniform1ui") glUniform1ui(x[0],x[1]);
else if(fn=="uniform2ui") glUniform2ui(x[0],x[1],x[2]);
else if(fn=="uniform3ui") glUniform3ui(x[0],x[1],x[2],x[3]);
else if(fn=="uniform4ui") glUniform4ui(x[0],x[1],x[2],x[3],x[4]);
else if(fn=="uniform1uiv") glUniform1uiv(x[0],x[1],( const GLuint *)p[2]);
else if(fn=="uniform2uiv") glUniform2uiv(x[0],x[1],( const GLuint *)p[2]);
else if(fn=="uniform3uiv") glUniform3uiv(x[0],x[1],( const GLuint *)p[2]);
else if(fn=="uniform4uiv") glUniform4uiv(x[0],x[1],( const GLuint *)p[2]);
else if(fn=="clearBufferiv") glClearBufferiv(x[0],x[1],( const GLint *)p[2]);
else if(fn=="clearBufferuiv") glClearBufferuiv(x[0],x[1],( const GLuint *)p[2]);
else if(fn=="drawArraysInstanced") glDrawArraysInstanced(x[0],x[1],x[2],x[3]);
else if(fn=="drawElementsInstanced") glDrawElementsInstanced(x[0],x[1],x[2],( const GLvoid *)p[3],x[4]);
else if(fn=="vertexAttribDivisor") glVertexAttribDivisor(x[0],x[1]);
else if(fn=="bindRenderbuffer") glBindRenderbuffer(x[0],x[1]);
else if(fn=="genRenderbuffers") glGenRenderbuffers(x[0],( GLuint *)p[1]);
else if(fn=="renderbufferStorage") glRenderbufferStorage(x[0],x[1],x[2],x[3]);
else if(fn=="bindFramebuffer") glBindFramebuffer(x[0],x[1]);
else if(fn=="genFramebuffers") glGenFramebuffers(x[0],( GLuint *)p[1]);
else if(fn=="checkFramebufferStatus") ret=glCheckFramebufferStatus(x[0]);
else if(fn=="framebufferTexture2D") glFramebufferTexture2D(x[0],x[1],x[2],x[3],x[4]);
else if(fn=="framebufferRenderbuffer") glFramebufferRenderbuffer(x[0],x[1],x[2],x[3]);
else if(fn=="generateMipmap") glGenerateMipmap(x[0]);
else if(fn=="blitFramebuffer") glBlitFramebuffer(x[0],x[1],x[2],x[3],x[4],x[5],x[6],x[7],x[8],x[9]);
else if(fn=="renderbufferStorageMultisample") glRenderbufferStorageMultisample(x[0],x[1],x[2],x[3],x[4]);
else if(fn=="framebufferTextureLayer") glFramebufferTextureLayer(x[0],x[1],x[2],x[3],x[4]);
else if(fn=="bindVertexArray") glBindVertexArray(x[0]);
else if(fn=="genVertexArrays") glGenVertexArrays(x[0],( GLuint *)p[1]);
else if(fn=="getUniformBlockIndex") ret=glGetUniformBlockIndex(x[0],( const GLchar *)p[1]);
else if(fn=="uniformBlockBinding") glUniformBlockBinding(x[0],x[1],x[2]);
else if(fn=="getShaderPrecisionFormat") glGetShaderPrecisionFormat(x[0],x[1],( GLint *)p[2],( GLint *)p[3]);

 else fprintf(stderr,"unimplemented %s\n",name);
 int err=glGetError(); if(err) fprintf(stderr,"error %x %s: %g %g %g %g %g\n",err,name,x[0],x[1],x[2],x[3],x[4]);
 napi_create_double(e,ret,&val); return val;
}
NAPI_MODULE_INIT() {napi_value fn;napi_create_function(env,"call",4,call,NULL,&fn);return fn;}

