# Teste de carga do Navalha (dezembro de 2026)

Feito num Postgres 16 local, montado igual ao do Supabase (mesmas regras de segurança, papéis e funções).
Nada rodou no banco de verdade nem no site no ar. Os scripts ficam em `scripts/carga/`.

## O que foi simulado

- **201 barbearias** no mesmo banco: uma gigante (20 barbeiros, 30 mil clientes, 5 anos de histórico) e 200 comuns
  (2 a 6 barbeiros, 1.500 clientes, 1 ano e meio).
- **2,2 milhões de horários**, 2,2 milhões de pagamentos, 330 mil clientes, 444 mil lançamentos de caixa,
  341 mil movimentos de estoque, 27 mil planos ativos. Banco com 1,5 GB.

## 1. Disputas ao mesmo tempo (`race.mjs`)

| Situação | Antes | Depois |
|---|---|---|
| 200 clientes tocam no mesmo horário | 1 agendado, 199 "ocupado" | igual |
| 150 clientes em horários que se sobrepõem | nenhum encavalado, mas **33 erros de "deadlock"** | nenhum encavalado, 0 deadlocks |
| Plano de 4 usos, 30 toques no app | no máximo 4 | igual |
| Plano de 4 usos, 12 marcações pelo **painel** | **12 usos pelo plano**, contador mostrando 2 | 4 pelo plano, contador 4 |
| Estoque com 50, 200 saídas | sai 50, fica 0 | igual |
| 500 lançamentos de caixa | nenhum perdido | igual |
| Saldo de abertura gravado em 10 telas | **5 saldos no mesmo mês** | 1 |
| 20 horários arrastados para o mesmo lugar | só 1 fica | igual |
| 10 faltas do mesmo cliente | **contador mostrava 3** | 10 |

## 2. Velocidade com anos de histórico (`bench.mjs`, barbearia gigante)

Tempo dentro do banco. No Supabase cada "pedido" ainda soma a ida e volta pela internet.

| Tela | Antes | Depois |
|---|---|---|
| Agenda do dia | 109 ms | 78 ms |
| Painel inicial, horários do mês | 2,2 s | 0,4 s |
| Financeiro do mês, atendimentos | **12,8 s** (passa do limite de 8 s do Supabase) | 0,07 s |
| Financeiro do mês, pagamentos | 5,0 s | 0,6 s |
| Lista de Clientes | **não termina** (29 s numa página só, 212 páginas) | 1 s |
| Cada horário marcado pelo plano | 0,22 s (lia a tabela inteira) | 0,003 s |
| App do cliente (horários livres, meus horários) | rápido | rápido |

Também achados e corrigidos no app:
- O painel inicial lia só os primeiros **mil** horários e pagamentos do mês. Uma barbearia grande tem 3.300:
  faturamento e atendimentos do mês apareciam menores. Agora lê todas as páginas.
- Ao ler de mil em mil ordenando só pela hora, **158 atendimentos sumiam** e outros vinham repetidos (vários
  barbeiros no mesmo horário). Agora toda leitura em páginas desempata pelo código da linha.

## 3. Uma barbearia vê ou mexe na outra? (`isolation.mjs`)

60 donos ao mesmo tempo tentaram ler, alterar, apagar e inserir nas 24 tabelas de outra barbearia, chamar funções
com o código da outra, e foram testados recepção, barbeiro, cliente e visitante: **2.351 tentativas, nenhum
vazamento**. Uma brecha de gravação foi achada e fechada: a equipe conseguia criar, na própria barbearia, um horário
com o barbeiro, o serviço ou o cliente de outra barbearia (ocupando a agenda alheia).

## 4. Uso misto pesado (`soak.mjs`)

Clientes vendo horários, agendando e desmarcando; recepção marcando e fechando; donos no Financeiro e Clientes;
estoque e caixa. Em máquina de 4 núcleos, com 60 conexões (como o Supabase usa):

- **400 pessoas por 2 minutos**, cada uma agindo a cada ~2 s: 30.484 operações (254 por segundo), 3.185 horários novos.
  Metade das respostas em até 0,6 s, 95% em até 1,1 s (relatórios pesados até 8 s).
- **0 deadlocks, 0 horários encavalados, 0 estoque negativo, 0 erros inesperados.**
- 150 pessoas sem pausa nenhuma: 0 deadlocks e 0 duplicados; só a lista de Clientes da gigante passou do limite
  de 8 s em 2 de 439 vezes, com a máquina no limite.

## O que este teste não prova

- **Limites do plano do Supabase**: o plano grátis tem CPU e memória bem menores que esta máquina, pausa sem uso e
  não tem backup diário. O plano Pro (com computação maior) é necessário para barbearias grandes.
- **Limites da Vercel**: tempo máximo por página e número de acessos do plano.
- **Internet**: cada pedido ao Supabase soma 30 a 80 ms de ida e volta, que aqui não existem.
- **WhatsApp, pagamento online e login de verdade** não entram aqui (dependem das contas na Meta e Asaas/Stripe).
- Uso real: só 2 a 4 semanas numa barbearia de verdade mostram erros de uso e de tela.
