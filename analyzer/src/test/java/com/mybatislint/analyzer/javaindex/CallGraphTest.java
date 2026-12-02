package com.mybatislint.analyzer.javaindex;

import com.mybatislint.analyzer.discovery.ExcludePatterns;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import java.util.Map;
import java.util.Set;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

class CallGraphTest {

    @Test
    void followsControllerServiceInterfaceAndMapper(@TempDir Path workspace) throws IOException {
        write(workspace, "mapper/UserMapper.java", """
                package com.example.mapper;
                public interface UserMapper {
                    User findById(long id);
                    void update(User user);
                }
                """);
        write(workspace, "service/UserService.java", """
                package com.example.service;
                public interface UserService {
                    User getUser(long id);
                    void rename(long id, String name);
                }
                """);
        write(workspace, "service/UserServiceImpl.java", """
                package com.example.service;
                import com.example.mapper.UserMapper;
                public class UserServiceImpl implements UserService {
                    private final UserMapper userMapper;
                    UserServiceImpl(UserMapper userMapper) { this.userMapper = userMapper; }
                    public User getUser(long id) { return userMapper.findById(id); }
                    public void rename(long id, String name) {
                        User user = getUser(id);
                        this.userMapper.update(user);
                    }
                }
                """);
        write(workspace, "web/UserController.java", """
                package com.example.web;
                import com.example.service.UserService;
                import org.springframework.web.bind.annotation.*;
                @RestController
                @RequestMapping("/api/users")
                public class UserController {
                    private final UserService userService;
                    public UserController(UserService userService) { this.userService = userService; }
                    @GetMapping("/{id}")
                    public User show(@PathVariable long id) { return userService.getUser(id); }
                    @PutMapping(value = "/{id}/name")
                    public void rename(@PathVariable long id, @RequestBody String name) { userService.rename(id, name); }
                }
                """);
        write(workspace, "batch/NightlyJob.java", """
                package com.example.batch;
                import com.example.service.UserService;
                public class NightlyJob {
                    private UserService service;
                    @Scheduled(cron = "0 0 3 * * *")
                    public void run() { service.rename(1L, "x"); }
                }
                """);

        CallGraph graph = graph(workspace, Map.of("com.example.mapper.UserMapper", Set.of("findById", "update")));

        // 入口は近いものから順に見つかるので、順番ではなく中身を比べる。
        assertEquals(Set.of("GET /api/users/{id}", "PUT /api/users/{id}/name", "@Scheduled"),
                Set.copyOf(labels(graph.entryPointsOf("com.example.mapper.UserMapper", "findById"))));
        assertEquals(Set.of("PUT /api/users/{id}/name", "@Scheduled"),
                Set.copyOf(labels(graph.entryPointsOf("com.example.mapper.UserMapper", "update"))));

        CallGraph.MethodNode getUser = graph.methods().get("com.example.service.UserServiceImpl#getUser/1");
        assertEquals("UserServiceImpl.getUser", getUser.label());
        assertEquals(6, getUser.line());
        // UserServiceImpl.getUser の呼び出し元には、UserService.getUser を呼ぶ Controller も入る。
        assertTrue(getUser.callers().stream().anyMatch(c -> c.method().equals("com.example.web.UserController#show/1")));
        assertTrue(getUser.callers().stream().noneMatch(CallGraph.Caller::inferred));
        assertEquals("GET /api/users/{id}",
                graph.methods().get("com.example.web.UserController#show/1").entryPoint().label());
    }

    @Test
    void findsStringStatementCallsAndInfersOnlyUniqueNames(@TempDir Path workspace) throws IOException {
        write(workspace, "Dao.java", """
                package com.example;
                public class Dao {
                    private SqlSession sqlSession;
                    public List<Object> all() { return sqlSession.selectList("com.example.OrderMapper.findAll"); }
                }
                """);
        write(workspace, "OrderMapper.java", """
                package com.example;
                public interface OrderMapper { int countOrders(); Object findById(long id); }
                """);
        write(workspace, "OtherMapper.java", """
                package com.example;
                public interface OtherMapper { Object findById(long id); }
                """);
        write(workspace, "Reports.java", """
                package com.example;
                public class Reports {
                    public void run() {
                        var mapper = lookup();
                        mapper.countOrders();
                        mapper.findById(1L);
                    }
                    private Object lookup() { return null; }
                }
                """);

        CallGraph graph = graph(workspace, Map.of("com.example.OrderMapper", Set.of("findAll", "countOrders", "findById")));

        CallGraph.StatementCallers findAll = statement(graph, "findAll");
        assertEquals(List.of("com.example.Dao#all/0"), findAll.callers().stream().map(CallGraph.Caller::method).toList());

        // countOrders はワークスペースに 1 つしかないので、型が分からない呼び出しを「推定」として結ぶ。
        List<CallGraph.Caller> countCallers = graph.methods().get("com.example.OrderMapper#countOrders/0").callers();
        assertEquals(1, countCallers.size());
        assertTrue(countCallers.get(0).inferred());
        // findById は 2 つの Mapper にあるので、どちらとも結ばない。
        assertTrue(graph.methods().get("com.example.OrderMapper#findById/1").callers().isEmpty());
    }

    @Test
    void doesNotCountCallsOnTypesOutsideTheWorkspace(@TempDir Path workspace) throws IOException {
        write(workspace, "UserMapper.java", """
                package com.example;
                public interface UserMapper { java.util.List<Object> findAll(); }
                """);
        write(workspace, "Other.java", """
                package com.example;
                import java.util.ArrayList;
                public class Other {
                    private final ArrayList<Object> list = new ArrayList<>();
                    public void clear() { list.findAll(); }
                }
                """);
        CallGraph graph = graph(workspace, Map.of("com.example.UserMapper", Set.of("findAll")));
        assertTrue(graph.methods().get("com.example.UserMapper#findAll/0").callers().isEmpty());
        assertNull(graph.methods().get("com.example.Other#clear/0"));
    }

    @Test
    void handlesJaxRsListenersAndMain(@TempDir Path workspace) throws IOException {
        write(workspace, "UserMapper.java", """
                package com.example;
                public interface UserMapper { void touch(); }
                """);
        write(workspace, "Resource.java", """
                package com.example;
                @Path("/v1")
                public class Resource {
                    private UserMapper mapper;
                    @GET @Path("users") public void list() { mapper.touch(); }
                    @KafkaListener(topics = "t") public void onMessage(String m) { mapper.touch(); }
                    public static void main(String[] args) { new Resource().list(); }
                }
                """);
        CallGraph graph = graph(workspace, Map.of("com.example.UserMapper", Set.of("touch")));
        assertEquals(Set.of("GET /v1/users", "@KafkaListener", "main"),
                Set.copyOf(labels(graph.entryPointsOf("com.example.UserMapper", "touch"))));
        assertFalse(graph.isEmpty());
    }

    @Test
    void treatsControllerMethodsWithoutUrlAnnotationsAsEntryPoints(@TempDir Path workspace) throws IOException {
        write(workspace, "UserMapper.java", """
                package com.example;
                public interface UserMapper { Object find(long id); }
                """);
        write(workspace, "UserService.java", """
                package com.example;
                public class UserService {
                    private UserMapper mapper;
                    public Object load(long id) { return mapper.find(id); }
                }
                """);
        // 注釈を使わない Controller(Struts の Action や社内フレームワークのようなもの)。
        write(workspace, "UserController.java", """
                package com.example;
                public class UserController {
                    private UserService service;
                    public Object show(long id) { return lookup(id); }
                    private Object lookup(long id) { return service.load(id); }
                }
                """);
        write(workspace, "UserListAction.java", """
                package com.example;
                public class UserListAction {
                    private UserService service;
                    public String execute() { service.load(1L); return "ok"; }
                }
                """);
        write(workspace, "AdminPage.java", """
                package com.example;
                @Controller
                public class AdminPage {
                    private UserService service;
                    String view(long id) { service.load(id); return "admin"; }
                }
                """);
        write(workspace, "UserHelper.java", """
                package com.example;
                public class UserHelper {
                    private UserService service;
                    public void warm() { service.load(0L); }
                }
                """);
        CallGraph graph = graph(workspace, Map.of("com.example.UserMapper", Set.of("find")));

        assertEquals(Set.of("UserController.show", "UserListAction.execute", "AdminPage.view"),
                Set.copyOf(labels(graph.entryPointsOf("com.example.UserMapper", "find"))));
        assertEquals("controller", graph.methods().get("com.example.UserController#show/1").entryPoint().kind());
        // private の補助メソッドや、Controller でないクラスは入口にしない。
        assertNull(graph.methods().get("com.example.UserController#lookup/1").entryPoint());
        assertNull(graph.methods().get("com.example.UserHelper#warm/0").entryPoint());
    }

    @Test
    void keepsTheUrlWhenAControllerHasAMappingAnnotation(@TempDir Path workspace) throws IOException {
        write(workspace, "UserMapper.java", """
                package com.example;
                public interface UserMapper { Object find(long id); }
                """);
        write(workspace, "UserController.java", """
                package com.example;
                @RestController
                @RequestMapping("/api/users")
                public class UserController {
                    private UserMapper mapper;
                    @GetMapping("/{id}") public Object show(long id) { return mapper.find(id); }
                }
                """);
        CallGraph graph = graph(workspace, Map.of("com.example.UserMapper", Set.of("find")));
        assertEquals(List.of("GET /api/users/{id}"), labels(graph.entryPointsOf("com.example.UserMapper", "find")));
    }

    private static CallGraph graph(Path workspace, Map<String, Set<String>> statements) {
        return CallGraph.build(JavaSources.parse(workspace, ExcludePatterns.none()), statements);
    }

    private static CallGraph.StatementCallers statement(CallGraph graph, String id) {
        return graph.statements().stream().filter(s -> s.id().equals(id)).findFirst().orElseThrow();
    }

    private static List<String> labels(List<CallGraph.EntryPoint> entryPoints) {
        return entryPoints.stream().map(CallGraph.EntryPoint::label).toList();
    }

    private static void write(Path workspace, String relative, String source) throws IOException {
        Path file = workspace.resolve(relative);
        Files.createDirectories(file.getParent());
        Files.writeString(file, source);
    }
}
