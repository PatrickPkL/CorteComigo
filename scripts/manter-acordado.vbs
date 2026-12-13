' ============================================================
'  Corte Comigo - manter-acordado.vbs
'  A Hostinger encerra o processo Node depois de um tempo sem
'  visitas; o proximo acesso paga o boot ("Preparando...").
'  Este script faz um GET silencioso em /health para manter o
'  app quente. Rodado por uma Tarefa Agendada a cada 2 minutos.
'  Nao abre janela e nao mostra nada.
' ============================================================
Option Explicit
On Error Resume Next

Dim http
Set http = CreateObject("MSXML2.ServerXMLHTTP.6.0")
http.setTimeouts 4000, 4000, 8000, 15000
http.open "GET", "https://www.cortecomigo.shop/health?keepalive=1", False
http.send

Set http = Nothing
