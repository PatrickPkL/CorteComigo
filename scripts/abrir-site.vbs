' ============================================================
'  Corte Comigo - abrir-site.vbs
'  Um clique = site aberto.
'   - servidor/banco ja no ar  -> abre o navegador na hora
'   - algum deles desligado    -> sobe tudo em segundo plano,
'     SEM janela, e abre o navegador na pagina de espera
'     (que se recarrega sozinha quando o app fica pronto)
'
'  Uso normal : duplo clique no atalho "Corte Comigo"
'  Modo boot  : wscript abrir-site.vbs silent   (sobe em segundo
'               plano sem abrir o navegador; usado no logon)
' ============================================================
Option Explicit

Dim fso, sh, raiz, url, silencioso, i, rc

Set fso = CreateObject("Scripting.FileSystemObject")
Set sh  = CreateObject("WScript.Shell")

raiz = fso.GetParentFolderName(fso.GetParentFolderName(WScript.ScriptFullName))
sh.CurrentDirectory = raiz
url = "http://localhost:3000/"

silencioso = False
For i = 0 To WScript.Arguments.Count - 1
  If LCase(WScript.Arguments(i)) = "silent" Then silencioso = True
Next

If Not fso.FolderExists(fso.BuildPath(raiz, ".pg")) Then
  fso.CreateFolder fso.BuildPath(raiz, ".pg")
End If

' ---------- helpers ----------

' Porta TCP escutando? ~0,2s. Usado no lugar de uma tentativa HTTP,
' que no Windows leva ~2s para falhar quando o servidor esta desligado.
Function PortaNoAr(porta)
  Dim exec, txt, padrao
  PortaNoAr = False
  padrao = ":" & porta
  On Error Resume Next
  Set exec = sh.Exec("cmd /c netstat -ano -p tcp | findstr LISTENING | findstr " & padrao)
  txt = exec.StdOut.ReadAll
  If InStr(txt, padrao) > 0 Then PortaNoAr = True
  Err.Clear
  On Error GoTo 0
End Function

' App carregou o banco? (so chamar quando a porta 3000 ja responde)
Function Pronto()
  Dim http, txt
  Pronto = False
  On Error Resume Next
  Set http = CreateObject("MSXML2.XMLHTTP")
  http.setTimeouts 1200, 1200, 1200, 2500
  http.Open "GET", "http://127.0.0.1:3000/health?t=" & Timer, False
  http.Send
  If Err.Number = 0 Then
    If http.Status = 200 Then
      txt = http.responseText
      If InStr(txt, """ready"":true") > 0 Then Pronto = True
    End If
  End If
  Err.Clear
  On Error GoTo 0
End Function

Sub GarantirBanco()
  If PortaNoAr(5432) Then Exit Sub
  rc = sh.Run("cmd /c docker start cc-postgres >nul 2>&1", 0, True)
  If rc = 0 Then Exit Sub
  ' Docker Desktop fechado: abre e espera o daemon (uma vez)
  If fso.FileExists("C:\Users\Diogo\AppData\Local\Programs\DockerDesktop\Docker Desktop.exe") Then
    sh.Run "cmd /c start """" ""C:\Users\Diogo\AppData\Local\Programs\DockerDesktop\Docker Desktop.exe""", 0, False
    For i = 1 To 120
      WScript.Sleep 500
      rc = sh.Run("cmd /c docker start cc-postgres >nul 2>&1", 0, True)
      If rc = 0 Then Exit For
    Next
  End If
End Sub

' ---------- 1) ja esta no ar? abre na hora ----------

If PortaNoAr(3000) Then
  If Pronto() Then
    If Not silencioso Then sh.Run url, 1, False
    WScript.Quit 0
  End If
  ' servidor escutando mas ainda carregando: cai no fluxo abaixo
Else
  GarantirBanco()
  ' servidor em segundo plano, sem janela
  sh.Run "cmd /c node server.js >> "".pg\server.log"" 2>&1", 0, False
End If

' No logon basta deixar subindo; nao precisa esperar nada.
If silencioso Then WScript.Quit 0

' ---------- 2) espera o servidor escutar (~0,5s) ----------

For i = 1 To 60
  If PortaNoAr(3000) Then Exit For
  WScript.Sleep 250
Next

' ---------- 3) espera o app carregar o banco (curto) ----------

For i = 1 To 40
  If Pronto() Then Exit For
  WScript.Sleep 200
Next

' ---------- 4) abre o navegador ----------
' Mesmo se o banco ainda estiver carregando, a pagina servida e a de
' espera, que se recarrega sozinha no instante em que o app pronta.

If PortaNoAr(3000) Then
  sh.Run url, 1, False
  WScript.Quit 0
End If

MsgBox "Nao consegui iniciar o Corte Comigo." & vbCrLf & vbCrLf & _
       "Veja o log: .pg\server.log" & vbCrLf & _
       "Se o Docker estiver fechado, abra o Docker Desktop e tente de novo.", _
       48, "Corte Comigo"
WScript.Quit 1
